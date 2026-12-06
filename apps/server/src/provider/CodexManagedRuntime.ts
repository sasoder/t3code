import { resolveManagedCodexHomeLayout } from "./CodexManagedHome.ts";
import { CodexSettings, ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as CodexInstallation from "./CodexInstallation.ts";
import { makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";
import {
  fetchChatGptModelCatalog,
  RawModelCatalog,
  type RawModelCatalog as RawModelCatalogType,
} from "./CodexChatGptModels.ts";
import { COMMAND_TIMEOUT_MS } from "./CodexManagedTokenProtocol.ts";
import { materializeCodexShadowHome } from "./Drivers/CodexHomeLayout.ts";

export interface CodexEffectiveRuntime {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly revision: string;
}
const CATALOG_PROBE_TIMEOUT = "5 seconds";
const decodeSettings = Schema.decodeSync(CodexSettings);
const encodeRawModelCatalog = Schema.encodeEffect(Schema.fromJsonString(RawModelCatalog));
const decodeRawModelCatalog = Schema.decodeUnknownOption(Schema.fromJsonString(RawModelCatalog));
const managedCodexLaunchArgs = (
  command: string,
  args: ReadonlyArray<string>,
  fallbackModelCatalogPath?: string,
) =>
  [
    'model_provider="openai_token_sharing"',
    // Codex persists this provider ID in rollouts and needs it unchanged to resume.
    // An explicit catalog URL disables bundled metadata fallback when discovery fails.
    `model_providers.openai_token_sharing={name="OpenAI Token Sharing",base_url="https://api.openai.com/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,auth={command=${JSON.stringify(command)},args=${JSON.stringify(args)},timeout_ms=${COMMAND_TIMEOUT_MS},refresh_interval_ms=0}}`,
    ...(fallbackModelCatalogPath !== undefined
      ? [`model_catalog_json=${JSON.stringify(fallbackModelCatalogPath)}`]
      : []),
    "features.api_key_model_discovery=true",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
  ]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");

export const makeCodexManagedRuntime = Effect.fn("makeCodexManagedRuntime")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly config: CodexSettings;
}) {
  const installation = yield* CodexInstallation.CodexInstallation;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const broker = yield* CodexManagedTokenBroker.CodexManagedTokenBroker;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environmentIdentity.getEnvironmentId;
  const invocation = yield* resolveSelfInvocation();
  const auth = yield* makeCodexChatGptAuth({
    instanceId: options.instanceId,
    defaultReturnUrl: new URL(
      "/welcome",
      config.devUrl ?? `http://localhost:${config.port}`,
    ).toString(),
  });
  const homeLayout = yield* resolveManagedCodexHomeLayout(
    config.stateDir,
    options.instanceId,
    options.config,
  );
  const homePath = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
  const catalogCachePath = (profileKey: string) =>
    path.join(
      config.stateDir,
      "providers",
      "codex",
      options.instanceId,
      "model-catalogs",
      `${profileKey}.json`,
    );
  const saveModelCatalog = (profileKey: string, catalog: RawModelCatalogType) =>
    catalog.models.length === 0
      ? Effect.void
      : encodeRawModelCatalog({ models: catalog.models }).pipe(
          Effect.flatMap((contents) =>
            writeFileStringAtomically({
              filePath: catalogCachePath(profileKey),
              contents,
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.catchCause((cause) =>
            Effect.logDebug("Failed to cache managed Codex model catalog.", { cause }),
          ),
        );
  const readCachedModelCatalogPath = (profileKey: string) => {
    const filePath = catalogCachePath(profileKey);
    return fs.readFileString(filePath).pipe(
      Effect.map((raw) => {
        const parsed = decodeRawModelCatalog(raw);
        return Option.isSome(parsed) && parsed.value.models.length > 0 ? filePath : undefined;
      }),
      Effect.catch(() => Effect.undefined),
    );
  };
  const resolveModelCatalogFallback = Effect.fn("resolveModelCatalogFallback")(function* (
    accessToken: string,
    profileKey: string,
    clientVersion: string | undefined,
  ) {
    const live = yield* fetchChatGptModelCatalog(accessToken, { clientVersion }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.timeoutOption(CATALOG_PROBE_TIMEOUT),
      Effect.map(Option.getOrUndefined),
      Effect.catch(() => Effect.undefined),
    );
    if (live !== undefined) {
      if (live.models.length > 0) {
        yield* saveModelCatalog(profileKey, live);
      }
      // Live discovery succeeded; omit model_catalog_json so Codex stays on
      // dynamic /models discovery instead of freezing the model list.
      return undefined;
    }
    // Discovery failed; fall back to the last-known-good catalog for this profile
    // so unbundled models keep their real metadata. If none is cached, omit
    // model_catalog_json so Codex keeps its bundled catalog fallback.
    return yield* readCachedModelCatalogPath(profileKey);
  });
  const resolveWithOptions = Effect.fn("resolveCodexManagedRuntime")(function* (resolveOptions: {
    readonly probeModelCatalog: boolean;
  }) {
    // Establish renewal availability before auth.access can consume a refresh token.
    const endpoint = yield* broker.endpoint.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail:
              "Could not prepare the private managed Codex token listener. Restart T3 and retry.",
            cause,
          }),
      ),
    );
    const executable = yield* installation.acquire().pipe(
      Effect.mapError(
        () =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "install",
            detail: "Set up managed Codex before starting a session.",
          }),
      ),
    );
    const credentials = yield* auth.access;
    const profileKey = yield* auth.profileKey(credentials);
    const fallbackModelCatalogPath = resolveOptions.probeModelCatalog
      ? yield* resolveModelCatalogFallback(credentials.accessToken, profileKey, executable.version)
      : undefined;
    const authArgs = selfInvocationArgs(invocation, [
      "__managed-chatgpt-token",
      endpoint,
      options.instanceId,
      environmentId,
      profileKey,
    ]);
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail: cause.message,
          }),
      ),
    );
    yield* fs.makeDirectory(homePath, { recursive: true }).pipe(
      Effect.mapError(
        () =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail: "Could not prepare the managed Codex runtime.",
          }),
      ),
    );
    // Ambient CLI overrides cannot redirect a T3-owned token to a different provider.
    const environment: NodeJS.ProcessEnv = {
      ...options.environment,
      CODEX_HOME: homePath,
    };
    delete environment.ACCESS_TOKEN;
    delete environment.T3CODE_CODEX_LAUNCH_ARGS;
    delete environment.OPENAI_API_KEY;
    delete environment.OPENAI_BASE_URL;
    return {
      config: decodeSettings({
        enabled: options.enabled,
        setupMode: "managed",
        binaryPath: executable.executablePath,
        homePath,
        launchArgs: managedCodexLaunchArgs(invocation.command, authArgs, fallbackModelCatalogPath),
      }),
      environment,
      revision: profileKey,
    } satisfies CodexEffectiveRuntime;
  });
  const resolve = resolveWithOptions({ probeModelCatalog: true });
  const resolveForProbe = resolveWithOptions({ probeModelCatalog: false });
  return {
    auth,
    resolve,
    resolveForProbe,
    saveModelCatalog,
    installation,
    homePath,
    homeLayout,
  };
});
