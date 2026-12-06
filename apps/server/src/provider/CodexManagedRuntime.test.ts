// @effect-diagnostics nodeBuiltinImport:off - checks the host's default Codex directory without writing to it.
import * as NodeURL from "node:url";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings, EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import { makeCodexManagedRuntime } from "./CodexManagedRuntime.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";
import { codexAppServerArgs } from "./codexLaunchArgs.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSettings = Schema.decodeSync(CodexSettings);
const decodeCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Array(Schema.String)])),
);
it.live.each(
  (["managed", "local"] as const).flatMap((source) =>
    (["primary", "additional"] as const).map((account) => ({ source, account })),
  ),
)(
  "$source Codex $account account shares home state without routing owned tokens through ambient CLI overrides",
  ({ source, account }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make(
        account === "primary" ? "codex" : "codex-personal",
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "codex-shared-home-" });
      yield* fs.writeFileString(path.join(sharedHome, "auth.json"), "native-auth-unchanged");
      yield* fs.writeFileString(path.join(sharedHome, "config.toml"), "# shared config\n");
      const data = new Map<string, Uint8Array>();
      let renewals = 0;
      const secrets = ServerSecretStore.ServerSecretStore.of({
        get: (key) => Effect.sync(() => Option.fromUndefinedOr(data.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            data.set(key, value);
          }),
        remove: (key) =>
          Effect.sync(() => {
            data.delete(key);
          }),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
      });
      let leases = 0;
      const executable = {
        executablePath:
          source === "managed" ? "/isolated/tools/codex/0.156.1/bin/codex" : "/user/bin/codex",
        managedVersionDirectory: source === "managed" ? "/isolated/tools/codex/0.156.1" : null,
        source,
        version: "0.156.1",
      };
      const layerInstaller = Layer.mock(CodexInstallation.CodexInstallation)({
        managedDirectory: "/isolated/tools/codex",
        resolve: () => Effect.succeed(executable),
        acquire: () =>
          Effect.gen(function* () {
            leases++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                leases--;
              }),
            );
            return executable;
          }),
      });
      yield* Effect.gen(function* () {
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const json = yield* encodeJson({
          clientId: "oaiapp_test",
          accessToken: "dummy-owned-access",
          refreshToken: "dummy-refresh",
          expiresAt: (yield* Clock.currentTimeMillis) + 3_600_000,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "test-user",
          email: null,
        });
        yield* store.set(new TextEncoder().encode(json));
        const hostEnv = yield* HostProcess.Environment;
        const ambient = {
          CODEX_HOME: "/user/.codex",
          ACCESS_TOKEN: "ambient-bearer",
          T3CODE_HOME: path.join(sharedHome, "wrong-server-home"),
          OPENAI_API_KEY: "dummy-global-key",
          OPENAI_BASE_URL: "https://user-proxy.test",
          T3CODE_CODEX_LAUNCH_ARGS: "--config model_provider=global-proxy",
          PATH: hostEnv.PATH,
          SystemRoot: hostEnv.SystemRoot,
        };
        const runtime = yield* makeCodexManagedRuntime({
          instanceId,
          enabled: true,
          config: decodeSettings({ setupMode: "managed", homePath: sharedHome }),
          environment: ambient,
        });
        yield* Effect.gen(function* () {
          const effective = yield* runtime.resolve;
          assert.strictEqual(leases, 1);
          assert.strictEqual(effective.config.binaryPath, executable.executablePath);
          assert.notStrictEqual(effective.config.homePath, ambient.CODEX_HOME);
          assert.equal(runtime.homeLayout.sharedHomePath, sharedHome);
          if (account === "primary") {
            assert.equal(effective.config.homePath, sharedHome);
            assert.equal(runtime.homeLayout.mode, "direct");
          } else {
            assert.include(effective.config.homePath, instanceId);
            assert.include(effective.config.homePath, "userdata/providers/codex");
            assert.equal(runtime.homeLayout.mode, "authOverlay");
            assert.equal(
              yield* fs.readLink(path.join(effective.config.homePath, "sessions")),
              path.join(sharedHome, "sessions"),
            );
            assert.equal(
              yield* fs.readLink(path.join(effective.config.homePath, "config.toml")),
              path.join(sharedHome, "config.toml"),
            );
            assert.isFalse(yield* fs.exists(path.join(effective.config.homePath, "auth.json")));
          }
          assert.isUndefined(effective.environment.ACCESS_TOKEN);
          assert.isUndefined(effective.environment.OPENAI_API_KEY);
          assert.isUndefined(effective.environment.OPENAI_BASE_URL);
          assert.isUndefined(effective.environment.T3CODE_CODEX_LAUNCH_ARGS);
          const args = codexAppServerArgs(effective.config.launchArgs);
          assert.include(args, 'model_provider="openai_token_sharing"');
          const provider = args.find((arg) =>
            arg.startsWith("model_providers.openai_token_sharing="),
          )!;
          assert.include(provider, 'base_url="https://api.openai.com/v1"');
          assert.notInclude(provider, "model_catalog_url");
          assert.notInclude(provider, "env_key");
          assert.include(provider, "refresh_interval_ms=0");
          // regression: #16132 Codex fetches each token through this helper, so a running
          // session picks up renewals instead of keeping the token it launched with.
          if (source === "managed" && account === "primary") {
            const commandMatch = /auth=\{command=(.*),args=(\[.*\]),timeout_ms=/u.exec(provider);
            assert.isNotNull(commandMatch);
            const [command, helperArgs] = decodeCommand(
              `[${commandMatch![1]},${commandMatch![2]}]`,
            );
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const runHelper = Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make(command, helperArgs, {
                  extendEnv: false,
                  env: effective.environment,
                }),
              );
              const [stdout, stderr, code] = yield* Effect.all(
                [
                  child.stdout.pipe(Stream.decodeText(), Stream.mkString),
                  child.stderr.pipe(Stream.decodeText(), Stream.mkString),
                  child.exitCode,
                ],
                { concurrency: "unbounded" },
              );
              return { stdout, stderr, code: Number(code) };
            }).pipe(Effect.scoped);
            assert.deepEqual(yield* runHelper, {
              stdout: "dummy-owned-access",
              stderr: "",
              code: 0,
            });
            const saved = Option.getOrThrow(yield* runtime.auth.read);
            const expired = yield* encodeJson({ ...saved, expiresAt: 0 });
            yield* store.set(new TextEncoder().encode(expired));
            assert.deepEqual(yield* runHelper, { stdout: "renewed-access", stderr: "", code: 0 });
            assert.equal(renewals, 1);
            assert.equal(
              Option.getOrThrow(yield* runtime.auth.read).refreshToken,
              "renewed-refresh",
            );
            assert.equal((yield* runtime.resolve).revision, effective.revision);
            const replaced = yield* encodeJson({ ...saved, subject: "replacement-user" });
            yield* store.set(new TextEncoder().encode(replaced));
            const refused = yield* runHelper;
            assert.equal(refused.code, 1);
            assert.equal(refused.stdout, "");
            assert.isFalse(yield* fs.exists(ambient.T3CODE_HOME));
          }
          assert.include(args, "features.api_key_model_discovery=true");
          assert.include(args, "features.multi_agent=false");
          assert.include(args, "features.multi_agent_v2=false");
          assert.notInclude(effective.config.launchArgs, "model_catalog_json");
          assert.notInclude(effective.config.launchArgs, "x-openai-chatpass-test");
          assert.include(provider, "supports_websockets=false");
          assert.include(provider, "requires_openai_auth=false");
          for (const secret of ["dummy-owned-access", "dummy-refresh", "ambient-bearer"]) {
            assert.notInclude(effective.config.launchArgs, secret);
            assert.notInclude(JSON.stringify(effective.environment), secret);
          }
          assert.strictEqual(ambient.CODEX_HOME, "/user/.codex");
        }).pipe(Effect.scoped);
        assert.strictEqual(leases, 0);
        yield* runtime.auth.controller.logout(Effect.void);
        assert.equal(
          yield* fs.readFileString(path.join(sharedHome, "auth.json")),
          "native-auth-unchanged",
        );
      }).pipe(
        Effect.provide(CodexManagedTokenBroker.layer),
        Effect.provideService(HostProcess.Arguments, [
          process.execPath,
          NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
        ]),
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(
            EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
          ),
        }),
        Effect.provide(layerInstaller),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              assert.isTrue(
                [
                  "https://auth.openai.com/.well-known/openid-configuration",
                  "https://auth.openai.com/revoke",
                  "https://auth.openai.com/api/accounts/oauth/token",
                  "https://api.openai.com/v1/models",
                ].includes(request.url),
              );
              if (request.url === "https://api.openai.com/v1/models") {
                assert.isTrue(
                  request.headers.authorization === "Bearer dummy-owned-access" ||
                    request.headers.authorization === "Bearer renewed-access",
                );
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    models: [
                      {
                        slug: "gpt-6.1-sol",
                        display_name: "GPT-6.1 Sol",
                        visibility: "list",
                      },
                    ],
                  }),
                );
              }
              if (request.url.endsWith("/token")) {
                renewals++;
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    access_token: "renewed-access",
                    refresh_token: "renewed-refresh",
                    token_type: "Bearer",
                    expires_in: 3600,
                    scope: "chatgpt.tokens.use.direct",
                  }),
                );
              }
              return HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/revoke")
                  ? new Response(null, { status: 200 })
                  : Response.json({
                      issuer: "https://auth.openai.com",
                      authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                      token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                      jwks_uri: "https://auth.openai.com/jwks",
                      revocation_endpoint: "https://auth.openai.com/revoke",
                    }),
              );
            }),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-managed-runtime-",
        }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);

const decodeJsonString = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const parseModelCatalogJsonArg = (args: ReadonlyArray<string>): string | undefined => {
  const entry = args.find((arg) => arg.startsWith("model_catalog_json="));
  if (entry === undefined) return undefined;
  const raw = decodeJsonString(entry.slice("model_catalog_json=".length));
  if (typeof raw !== "string") {
    assert.fail("Expected model_catalog_json argument to decode to a string path.");
  }
  return raw;
};

const makeCatalogFallbackHarness = Effect.fn("makeCatalogFallbackHarness")(function* (
  handleModelsRequest: (request: {
    readonly url: string;
    readonly authorization: string | undefined;
    readonly clientVersion: string | undefined;
  }) => Response,
) {
  const instanceId = ProviderInstanceId.make("codex");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "codex-catalog-home-" });
  const data = new Map<string, Uint8Array>();
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (key) => Effect.sync(() => Option.fromUndefinedOr(data.get(key))),
    set: (key, value) =>
      Effect.sync(() => {
        data.set(key, value);
      }),
    remove: (key) =>
      Effect.sync(() => {
        data.delete(key);
      }),
    create: () => Effect.die("unused"),
    getOrCreateRandom: () => Effect.die("unused"),
  });
  const executable = {
    executablePath: "/isolated/tools/codex/0.166.0/bin/codex",
    managedVersionDirectory: "/isolated/tools/codex/0.166.0",
    source: "managed" as const,
    version: "0.166.0",
  };
  const layerInstaller = Layer.mock(CodexInstallation.CodexInstallation)({
    managedDirectory: "/isolated/tools/codex",
    resolve: () => Effect.succeed(executable),
    acquire: () => Effect.succeed(executable),
  });
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.url === "https://api.openai.com/v1/models") {
          const clientVersion = Option.getOrUndefined(
            UrlParams.getFirst(request.urlParams, "client_version"),
          );
          return HttpClientResponse.fromWeb(
            request,
            handleModelsRequest({
              url: request.url,
              authorization: request.headers.authorization,
              clientVersion,
            }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            issuer: "https://auth.openai.com",
            authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
            token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
            jwks_uri: "https://auth.openai.com/jwks",
            revocation_endpoint: "https://auth.openai.com/revoke",
          }),
        );
      }),
    ),
  );

  const seedAccount = Effect.fn("seedAccount")(function* (subject: string, accessToken: string) {
    const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
    const json = yield* encodeJson({
      clientId: "oaiapp_test",
      accessToken,
      refreshToken: "dummy-refresh",
      expiresAt: (yield* Clock.currentTimeMillis) + 3_600_000,
      earliestRefreshAt: null,
      scopes: ["chatgpt.tokens.use.direct"],
      subject,
      email: null,
    });
    yield* store.set(new TextEncoder().encode(json));
  });

  const baseLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.Arguments, [
      process.execPath,
      NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
    ]),
    Layer.succeed(ServerSecretStore.ServerSecretStore, secrets),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
    layerInstaller,
    httpLayer,
  );
  const envLayer = CodexManagedTokenBroker.layer.pipe(Layer.provideMerge(baseLayer));

  return { instanceId, fs, path, sharedHome, seedAccount, envLayer };
});

it.live(
  "omits model_catalog_url and model_catalog_json when discovery fails without a cached catalog so bundled models retain bundled metadata",
  () =>
    Effect.gen(function* () {
      const seenVersions: Array<string | undefined> = [];
      const h = yield* makeCatalogFallbackHarness(({ clientVersion }) => {
        seenVersions.push(clientVersion);
        return new Response(null, { status: 401 });
      });
      yield* Effect.gen(function* () {
        yield* h.seedAccount("bundled-user", "dummy-owned-access");
        const runtime = yield* makeCodexManagedRuntime({
          instanceId: h.instanceId,
          enabled: true,
          config: decodeSettings({ setupMode: "managed", homePath: h.sharedHome }),
          environment: {},
        });
        const effective = yield* runtime.resolve;
        const args = codexAppServerArgs(effective.config.launchArgs);
        const provider = args.find((arg) =>
          arg.startsWith("model_providers.openai_token_sharing="),
        )!;
        assert.notInclude(provider, "model_catalog_url");
        assert.isUndefined(parseModelCatalogJsonArg(args));
        assert.deepEqual(seenVersions, ["0.166.0"]);
      }).pipe(Effect.provide(h.envLayer));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-managed-catalog-bundled-",
        }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);

it.live(
  "falls back to the last-known-good model_catalog_json when discovery fails so unbundled models keep real metadata, then returns to live discovery on recovery",
  () =>
    Effect.gen(function* () {
      const unbundledModel = {
        slug: "gpt-6.2-sol",
        display_name: "GPT-6.2 Sol",
        visibility: "list",
        context_window: 500_000,
        effective_context_window_percent: 95,
        tool_mode: "code_mode_only",
        supports_search_tool: true,
        supported_in_api: true,
        priority: 0,
        shell_type: "shell_command",
        support_verbosity: true,
        truncation_policy: { mode: "tokens", limit: 10_000 },
        supported_reasoning_levels: [{ effort: "medium", description: "Balanced" }],
        experimental_supported_tools: [],
      };
      const newerModel = {
        ...unbundledModel,
        slug: "gpt-6.3-sol",
        display_name: "GPT-6.3 Sol",
      };
      let phase: "initial-200" | "outage-401" | "recovered-200" | "second-outage-401" =
        "initial-200";
      const h = yield* makeCatalogFallbackHarness(() => {
        if (phase === "initial-200") {
          return Response.json({ models: [unbundledModel] });
        }
        if (phase === "recovered-200") {
          return Response.json({ models: [unbundledModel, newerModel] });
        }
        return new Response(null, { status: 401 });
      });

      yield* Effect.gen(function* () {
        yield* h.seedAccount("unbundled-user", "dummy-owned-access");
        const runtime = yield* makeCodexManagedRuntime({
          instanceId: h.instanceId,
          enabled: true,
          config: decodeSettings({ setupMode: "managed", homePath: h.sharedHome }),
          environment: {},
        });

        // 1. Live discovery succeeds: cache is populated, live discovery stays active (no static override).
        const healthy = yield* runtime.resolve;
        const healthyArgs = codexAppServerArgs(healthy.config.launchArgs);
        assert.isUndefined(parseModelCatalogJsonArg(healthyArgs));
        assert.notInclude(
          healthyArgs.find((arg) => arg.startsWith("model_providers.openai_token_sharing="))!,
          "model_catalog_url",
        );

        // 2. Discovery fails with 401: fall back to the saved catalog containing gpt-6.2-sol's real metadata.
        phase = "outage-401";
        const fallback = yield* runtime.resolve;
        const fallbackArgs = codexAppServerArgs(fallback.config.launchArgs);
        const provider = fallbackArgs.find((arg) =>
          arg.startsWith("model_providers.openai_token_sharing="),
        )!;
        assert.notInclude(provider, "model_catalog_url");
        const catalogPath = parseModelCatalogJsonArg(fallbackArgs);
        assert.isDefined(catalogPath);
        const cachedRaw = yield* h.fs.readFileString(catalogPath!);
        assert.notInclude(cachedRaw, "dummy-owned-access");
        assert.notInclude(cachedRaw, "dummy-refresh");
        const cached = decodeJsonString(cachedRaw) as {
          readonly models: ReadonlyArray<Record<string, unknown>>;
        };
        assert.deepEqual(cached.models, [unbundledModel]);

        // 3. Discovery recovers with a newer model: drop model_catalog_json so the model list is not frozen.
        phase = "recovered-200";
        const recovered = yield* runtime.resolve;
        assert.isUndefined(
          parseModelCatalogJsonArg(codexAppServerArgs(recovered.config.launchArgs)),
        );

        // 4. A subsequent 401 serves the refreshed catalog including the newer model.
        phase = "second-outage-401";
        const refreshedFallback = yield* runtime.resolve;
        const refreshedPath = parseModelCatalogJsonArg(
          codexAppServerArgs(refreshedFallback.config.launchArgs),
        );
        assert.strictEqual(refreshedPath, catalogPath);
        const refreshed = decodeJsonString(yield* h.fs.readFileString(refreshedPath!)) as {
          readonly models: ReadonlyArray<Record<string, unknown>>;
        };
        assert.deepEqual(
          refreshed.models.map((model) => model.slug),
          ["gpt-6.2-sol", "gpt-6.3-sol"],
        );
      }).pipe(Effect.provide(h.envLayer));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-managed-catalog-unbundled-",
        }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);

it.live(
  "isolates cached fallback catalogs by account profile and ignores empty or corrupt cache files",
  () =>
    Effect.gen(function* () {
      const h = yield* makeCatalogFallbackHarness(() => new Response(null, { status: 401 }));
      yield* Effect.gen(function* () {
        yield* h.seedAccount("account-a", "token-a");
        const runtime = yield* makeCodexManagedRuntime({
          instanceId: h.instanceId,
          enabled: true,
          config: decodeSettings({ setupMode: "managed", homePath: h.sharedHome }),
          environment: {},
        });

        // Seeding via saveModelCatalog (as check() does via chatGptModels) backs a later 401 resolve.
        const initialProbe = yield* runtime.resolveForProbe;
        yield* runtime.saveModelCatalog(initialProbe.revision, {
          models: [{ slug: "gpt-6.2-sol", context_window: 500_000, tool_mode: "code_mode_only" }],
        });
        const accountA = yield* runtime.resolve;
        const accountACatalogPath = parseModelCatalogJsonArg(
          codexAppServerArgs(accountA.config.launchArgs),
        );
        assert.isDefined(accountACatalogPath);

        // Switching accounts must not hand account A's cached catalog to account B.
        yield* h.seedAccount("account-b", "token-b");
        const accountB = yield* runtime.resolve;
        assert.isUndefined(
          parseModelCatalogJsonArg(codexAppServerArgs(accountB.config.launchArgs)),
        );

        // Corrupt or empty cached catalog files must be ignored rather than breaking Codex startup.
        yield* h.seedAccount("account-a", "token-a");
        yield* h.fs.writeFileString(accountACatalogPath!, "{not-json");
        assert.isUndefined(
          parseModelCatalogJsonArg(codexAppServerArgs((yield* runtime.resolve).config.launchArgs)),
        );
        yield* h.fs.writeFileString(accountACatalogPath!, JSON.stringify({ models: [] }));
        assert.isUndefined(
          parseModelCatalogJsonArg(codexAppServerArgs((yield* runtime.resolve).config.launchArgs)),
        );
      }).pipe(Effect.provide(h.envLayer));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-managed-catalog-isolation-",
        }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);
