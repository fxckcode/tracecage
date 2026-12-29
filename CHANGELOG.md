# Changelog

## [0.3.0](https://github.com/fxckcode/tracecage/compare/v0.2.0...v0.3.0) (2026-12-29)


### Features

* **qa:** add outside-write, byte-size, schema-stability, env-leak checks and harden package runners ([b25f76f](https://github.com/fxckcode/tracecage/commit/b25f76fc62a9a9c69d071cfe87f24df2df50cf03))
* **qa:** add outside-write, byte-size, schema-stability, env-leak checks and harden package runners ([ba6a7da](https://github.com/fxckcode/tracecage/commit/ba6a7da74a44d2d53fe9941b80eb81a2bbee9a92))


### Bug Fixes

* **qa:** accept uv name@version as an exact pin ([61282cc](https://github.com/fxckcode/tracecage/commit/61282cc2938409be4ec2d69d68ef0c01019d073e))
* **qa:** close leak, outside-write, schema and package-runner gaps ([69a27b6](https://github.com/fxckcode/tracecage/commit/69a27b6c61b8492b73b58ffff93ef2afc6cb3314))
* **qa:** search unescaped error data, bound it, and close runner detection gaps ([eb2007c](https://github.com/fxckcode/tracecage/commit/eb2007c2422ddf2d5d8e0315e961dcc94b9fbae9))

## [0.2.0](https://github.com/fxckcode/tracecage/compare/v0.1.2...v0.2.0) (2026-12-28)


### Features

* **qa:** accept the qa-json and mcp scope as flags ([e8c1c41](https://github.com/fxckcode/tracecage/commit/e8c1c41abaae36081f7b2246e348df4336b64a28)), closes [#88](https://github.com/fxckcode/tracecage/issues/88)
* **qa:** negative, count and tools/list checks, and data passed between steps ([f1628e3](https://github.com/fxckcode/tracecage/commit/f1628e388e805c6a88f4a809ae458034bc1030ec)), closes [#85](https://github.com/fxckcode/tracecage/issues/85) [#86](https://github.com/fxckcode/tracecage/issues/86)
* **qa:** test HTTP servers and act as several identities ([b220103](https://github.com/fxckcode/tracecage/commit/b2201035b29b381751387e5feea9d80d1e930e0c)), closes [#84](https://github.com/fxckcode/tracecage/issues/84) [#87](https://github.com/fxckcode/tracecage/issues/87)


### Bug Fixes

* **qa:** harden url validation, deep references and identity connect failures ([beb6670](https://github.com/fxckcode/tracecage/commit/beb6670906a9340249313b412acc894bf5666306))
* **qa:** refuse identities on skill and plugin subjects ([a4218c5](https://github.com/fxckcode/tracecage/commit/a4218c574113df8c2e66f12a8d0574ff5259bf09))
* **qa:** report failed scenarios as failures, and test HTTP servers and identities ([4abc45d](https://github.com/fxckcode/tracecage/commit/4abc45db657b6e6ea64a76dd714d5c895c10e052))
* **qa:** store the verdict and scenario name, and fail on anything but pass ([90d5aec](https://github.com/fxckcode/tracecage/commit/90d5aec6a20300cf075911bb6e5e730122524797)), closes [#82](https://github.com/fxckcode/tracecage/issues/82) [#83](https://github.com/fxckcode/tracecage/issues/83)

## [0.1.2](https://github.com/fxckcode/tracecage/compare/v0.1.1...v0.1.2) (2026-12-28)


### Bug Fixes

* **cli:** make tracecage init write a runnable scenario ([a684ab0](https://github.com/fxckcode/tracecage/commit/a684ab0510722836fddeb8e8361dbb4f6e1a29ce))
* **cli:** make tracecage init write a runnable scenario ([102bc0e](https://github.com/fxckcode/tracecage/commit/102bc0e695e9d6737f1cee62fa0e69ae93650a66))

## [0.1.1](https://github.com/fxckcode/tracecage/compare/v0.1.0...v0.1.1) (2026-12-28)


### Bug Fixes

* **cli:** declare the bin path the way npm expects ([7d9daae](https://github.com/fxckcode/tracecage/commit/7d9daae239183b27cd491627af13f2ff1c997514))
* **cli:** declare the bin path the way npm expects ([23a88d8](https://github.com/fxckcode/tracecage/commit/23a88d8f7caab633c8f274c9b45c82f7b6bc6d68))
* **cli:** normalize the repository url for npm ([00c0ded](https://github.com/fxckcode/tracecage/commit/00c0ded4d8916a6139db97459cc639aedc618f6d))

## 0.1.0 (2026-12-28)


### Features

* add multi-agent batch runs with comparison view ([#12](https://github.com/fxckcode/tracecage/issues/12)) ([95cbbaa](https://github.com/fxckcode/tracecage/commit/95cbbaaa1c987a84065a6d8777a1fde5c61d3459))
* add runnable trace outcome fixtures ([762f287](https://github.com/fxckcode/tracecage/commit/762f287d5bb274300dc281b777bac1ffd9c4eea9))
* add runnable trace outcome fixtures ([4d4489e](https://github.com/fxckcode/tracecage/commit/4d4489ef0af0663642e1d1d2ba12fa2932d678e1))
* **agy:** add Antigravity CLI sandbox adapter with checksum-pinned image ([3095625](https://github.com/fxckcode/tracecage/commit/309562527a9322f3834e1f8be7d77d122368072b))
* **agy:** Antigravity CLI sandbox adapter ([531c68e](https://github.com/fxckcode/tracecage/commit/531c68e28363a42ebecc7cb3a017c75d22f43391))
* **claude:** add Claude Code sandbox adapter, auth flow and run pipeline ([df9a28a](https://github.com/fxckcode/tracecage/commit/df9a28a8e00c429b51a041cf0d643434690b4cb7))
* **claude:** Claude Code sandbox adapter, auth flow and run pipeline ([0eca1d8](https://github.com/fxckcode/tracecage/commit/0eca1d83a52d754e9201c7dc3395426e035a84ea))
* **cli:** add confirmed trace removal command ([6c10e74](https://github.com/fxckcode/tracecage/commit/6c10e749ae05979fe810b5b5f39e8e8cd259d68b))
* **cli:** add tracecage qa for direct MCP testing without an agent ([f61ac7b](https://github.com/fxckcode/tracecage/commit/f61ac7ba5243d22c21901c78627210989c22ea2d))
* **cli:** expose stored workspace diffs ([8ad1cb8](https://github.com/fxckcode/tracecage/commit/8ad1cb888e673b1066840c9d958e0c31439f6b97))
* **cli:** package publishable tracecage CLI and sync versions ([72f71cb](https://github.com/fxckcode/tracecage/commit/72f71cbf2ca99adbff4d7c33207206e917fc6974))
* **cli:** scaffold Bun monorepo and tracecage CLI skeleton ([07edade](https://github.com/fxckcode/tracecage/commit/07edadef10e3307ce0d969bb80d50fd50824a490))
* **cli:** scaffold Bun monorepo and tracecage CLI skeleton ([cb1d617](https://github.com/fxckcode/tracecage/commit/cb1d617b23f69c37e51c3789892f912cde7ffb2e))
* **cli:** store MCP events while the agent is still running ([aae8986](https://github.com/fxckcode/tracecage/commit/aae898666aa199b249e8e3a44765d219528ea274))
* **codex:** add Codex sandbox adapter, device auth and config.toml injection ([c180c34](https://github.com/fxckcode/tracecage/commit/c180c347dd4788ad0dfa8de53df2ec4547f3966c))
* **codex:** Codex sandbox adapter, device auth and config.toml injection ([5854e40](https://github.com/fxckcode/tracecage/commit/5854e40376e3a7b2f1b314a4b53c222a1585935f))
* **core:** add benchmark metrics and budgets to QA scenarios ([cdc7e71](https://github.com/fxckcode/tracecage/commit/cdc7e71c5279de2f6f899f2a3dea4a6f68f863f8))
* **core:** add Docker sandbox runtime with isolated volumes and workspace diffs ([858da33](https://github.com/fxckcode/tracecage/commit/858da337b172f5fe1ca663cc1155248af41f5492))
* **core:** add redaction rules, egress allowlist and OTLP export ([f44c270](https://github.com/fxckcode/tracecage/commit/f44c270fe7093089987b6b74ea7e5709eefdfcc6))
* **core:** add safe single-trace removal ([3f61909](https://github.com/fxckcode/tracecage/commit/3f61909667dd1c9087a25e7af3aa3c7e67c97122))
* **core:** add SQLite trace store with runs, invocations, events, diffs ([ade6cd5](https://github.com/fxckcode/tracecage/commit/ade6cd5f98712c696ce151212cc28500bdbe8c77))
* **core:** Docker sandbox runtime with isolated volumes and workspace diffs ([9f63dd1](https://github.com/fxckcode/tracecage/commit/9f63dd1318e8ea571c6c7924831c993e68412e87))
* **core:** evaluate declarative QA scenarios over a driver port ([e0b7d24](https://github.com/fxckcode/tracecage/commit/e0b7d24ac72a3eb8c51c1802fe60c5240e4c62f8))
* **core:** persist runs to SQLite through TraceSink ([50890b5](https://github.com/fxckcode/tracecage/commit/50890b506c1d066135596dfed409f9b6c9b6e6fa))
* **core:** redaction rules, egress allowlist and OTLP export ([4bd1db9](https://github.com/fxckcode/tracecage/commit/4bd1db9673970f575307d46ee6e209b6522b1642))
* **core:** resolve QA profiles and snapshot approved project inputs ([71e9b3c](https://github.com/fxckcode/tracecage/commit/71e9b3c3074b5c5058e2bdb13c4b951699509406))
* **core:** run a stdio MCP target in a disposable offline QA session ([0cb8361](https://github.com/fxckcode/tracecage/commit/0cb83618eed1bb89ed160a3b7daa11e0fececb3d))
* **core:** SQLite trace schema and local storage layer ([92a96e3](https://github.com/fxckcode/tracecage/commit/92a96e3cee98dce1827457cf296b3afd7bacaebf))
* **core:** user-defined QA scenarios with reproducible checks ([290f889](https://github.com/fxckcode/tracecage/commit/290f889060ecb13c9a2c58b0dff63c01c608d75e))
* **dashboard:** add an MCP calls page, run metrics and server list ([ac943e1](https://github.com/fxckcode/tracecage/commit/ac943e168bec9a7f053271aab9ead71000f99517))
* **dashboard:** add an MCP calls page, run metrics and server list ([74d59b1](https://github.com/fxckcode/tracecage/commit/74d59b16ec0f3ff521fc1d414e3d655edc2aa52a))
* **dashboard:** add Hono API server with SSE live event stream ([cfdf6d5](https://github.com/fxckcode/tracecage/commit/cfdf6d5b5178e50e01448f1f8917d7abb44af9b4))
* **dashboard:** add React + Vite observability UI with live SSE updates ([c3e2e72](https://github.com/fxckcode/tracecage/commit/c3e2e72d547a0f2f9fb2d6034991d740f39ac094))
* **dashboard:** Hono API server with SSE live event stream ([ad2bc45](https://github.com/fxckcode/tracecage/commit/ad2bc45db53d47f1a6fe9b7370de8bf059d44996))
* **dashboard:** page and search the whole run history ([c831f8a](https://github.com/fxckcode/tracecage/commit/c831f8a2ad64a8d1449ed0401482478be7da6fd7))
* **dashboard:** React + Vite observability UI with live SSE updates ([2f9aa33](https://github.com/fxckcode/tracecage/commit/2f9aa3305345d6f77404fa1d96618c3b7bea4cf0))
* **dashboard:** show each run as a trace with span details ([7680d61](https://github.com/fxckcode/tracecage/commit/7680d61936280486002a41364467355a9167a8af))
* **dashboard:** show each run as a trace with span details ([58d51ae](https://github.com/fxckcode/tracecage/commit/58d51ae88254a305b3d8bc8639564838b4c964c6))
* expose workspace diffs and standardize comparisons ([c242b3a](https://github.com/fxckcode/tracecage/commit/c242b3a19b966dd515559a449d5349a2ac6cea3e))
* **gateway:** add stdio wrapper and Streamable HTTP/SSE proxy with traced invocations ([2fc0877](https://github.com/fxckcode/tracecage/commit/2fc08772238f02880a5a030d22e9c59c75187428))
* **gateway:** stdio wrapper and Streamable HTTP/SSE proxy with traced invocations ([633e935](https://github.com/fxckcode/tracecage/commit/633e9351b7243fb95835483e61c484ae6845114b))
* **integrations:** package the portable QA skill with native stdio manifests ([#69](https://github.com/fxckcode/tracecage/issues/69)) ([77cee08](https://github.com/fxckcode/tracecage/commit/77cee081c0978139c90182c9d8cb0ccdcbbfe6e6))
* multi-agent batch runs, shared skills/plugins mounts and comparison view ([f49842b](https://github.com/fxckcode/tracecage/commit/f49842b42a652423882c16d46056367b7c6f8fb5))
* **opencode:** add OpenCode sandbox adapter with V1 auth storage and MCP config ([66d57cd](https://github.com/fxckcode/tracecage/commit/66d57cdb4cdbdfdbd51ace6e63be726ff328a1d4))
* **opencode:** OpenCode sandbox adapter ([738dbd2](https://github.com/fxckcode/tracecage/commit/738dbd2d050da2ee7e9023ae4e50ee90e07a05e9))
* page and search the whole run history ([0c43537](https://github.com/fxckcode/tracecage/commit/0c43537816d6d8cb39a0f53c711dbcdf551984d7))
* **qa:** add reference MCP fixtures and end-to-end smoke tests ([9ffdfee](https://github.com/fxckcode/tracecage/commit/9ffdfee9068f06cb41fee2eb8d7be190fe06b9df))
* **qa:** ejecutar escenarios locales desde agentes CLI con MCP, skills y plugins ([c655975](https://github.com/fxckcode/tracecage/commit/c6559756d4c6ef44fc6900c7e7ed0ac888cad16d))
* **qa:** expose connection-scoped scenario plans over stdio MCP and JSON ([#67](https://github.com/fxckcode/tracecage/issues/67)) ([6a360f8](https://github.com/fxckcode/tracecage/commit/6a360f86d19427b5827dd395b23c6c7784c0393b))
* **qa:** observe isolated skill and plugin use with scripted agent adapters ([#68](https://github.com/fxckcode/tracecage/issues/68)) ([70dadfe](https://github.com/fxckcode/tracecage/commit/70dadfe76f8bc3736e2e8af823a9db33cfb15193))
* **qa:** reference MCP fixtures, SQLite trace sink and end-to-end smoke tests ([a39a75d](https://github.com/fxckcode/tracecage/commit/a39a75d9016ee02e597ccfb52dd8edec52e96fb5))
* **qa:** registry-driven sandbox agents and remaining QA acceptance ([4f7eb68](https://github.com/fxckcode/tracecage/commit/4f7eb68ce0536d3b92af4cbfb0ab6685f3db9d6e))
* **qa:** select sandbox agents from the registry and cover the remaining QA acceptance ([68abbb7](https://github.com/fxckcode/tracecage/commit/68abbb722e2ec6e359437584b0984c0904e905f4))
* run a local MCP in a disposable QA sandbox without an agent ([e695d13](https://github.com/fxckcode/tracecage/commit/e695d1378579e16a53dceaff02e2ca60822349d0))
* safely remove one local trace ([829db52](https://github.com/fxckcode/tracecage/commit/829db5204f083ea3dfd194bb661061eb3ab67d13))
* show MCP calls live while an agent is running ([083c1e3](https://github.com/fxckcode/tracecage/commit/083c1e310f7b8d6b7b426ef7d4db72389eae64a8))
* standardize batch comparison metrics ([b87606a](https://github.com/fxckcode/tracecage/commit/b87606abef93ffe471ef9d2a59934c74a4013549))


### Bug Fixes

* **ci:** do not format package.json so release PRs pass lint ([db0cf7b](https://github.com/fxckcode/tracecage/commit/db0cf7bb4ba35cf4562801a76f94e1bef64b0858))
* **ci:** do not format package.json so release PRs pass lint ([28af840](https://github.com/fxckcode/tracecage/commit/28af840f6d74c16d0fb8c5ede7147f7928f50316))
* **cli:** keep MCP traces when the event log is truncated or the sandbox fails ([aa8c49e](https://github.com/fxckcode/tracecage/commit/aa8c49e5f2946a15eeb1750a2f602bdbb4d4e3ed))
* **cli:** record one run per agent when a batch member fails mid-run ([c66fd73](https://github.com/fxckcode/tracecage/commit/c66fd7333b8672d6f4d92137269a27ab29740078))
* **cli:** redact agent output before persisting it ([b71e91c](https://github.com/fxckcode/tracecage/commit/b71e91cdeef31f3d487036f4e1d17ed129bfc36c))
* **cli:** remove the duplicated buildAdapterImage left by the last merge ([def46e6](https://github.com/fxckcode/tracecage/commit/def46e60526b573dbcafd9cd05a1f350827cf918))
* **cli:** report skipped events through the run warning channel ([7e78313](https://github.com/fxckcode/tracecage/commit/7e783135cbc6dce4ea606c8866b6778b3c0b02b5))
* **cli:** scope runtime deps to packages and validate run --agents ([eab52ea](https://github.com/fxckcode/tracecage/commit/eab52ea5f0b1a8c91a7d6e90ab7ef2727275f3da))
* **core:** bound nesting and keep key redaction through QA evidence paths ([5dc6b99](https://github.com/fxckcode/tracecage/commit/5dc6b99a3887d76944568a2dd0e98d8ec8249689))
* **core:** bump run updated_at when saving workspace diffs ([5cd2338](https://github.com/fxckcode/tracecage/commit/5cd23383fc567bffc5bf9c92c4ad1e2d8ac0ad35))
* **core:** bump runs.updated_at when invocations or events are recorded ([95c166c](https://github.com/fxckcode/tracecage/commit/95c166c21e6525639e493012e931c46e72029d2e))
* **core:** close secret exposure through 8.3 names and the QA report ([0233743](https://github.com/fxckcode/tracecage/commit/0233743c78de0d643e3788bc41ff215327a9ce2d))
* **core:** export the QA driver port once when combined with sessions ([02aca77](https://github.com/fxckcode/tracecage/commit/02aca77439237a820c1a754b9c3fe7a0905ccfbb))
* **core:** group run stats by local calendar day ([03d1e0d](https://github.com/fxckcode/tracecage/commit/03d1e0d93b193089f43f65952baf3bbb3a5c0287))
* **core:** harden trace removal path validation ([a967798](https://github.com/fxckcode/tracecage/commit/a967798636207537dc5be7fecbb948a7a493a596))
* **core:** keep run search case-insensitive beyond ASCII ([f7b8252](https://github.com/fxckcode/tracecage/commit/f7b82521d88b91a8cb2278ccc8aba1bebec7eaf5))
* **core:** let the egress proxy resolve host.docker.internal on Linux ([9295c8c](https://github.com/fxckcode/tracecage/commit/9295c8c8e316f490619bb976ada1b3d999e11195))
* **core:** type the docker output stream as async iterable under the merged DOM lib ([190e5f0](https://github.com/fxckcode/tracecage/commit/190e5f06a969d1235371587ecae6dcdcce9c7c53))
* **dashboard:** drop the stored-at-finish wording and refresh metrics on live calls ([034fe98](https://github.com/fxckcode/tracecage/commit/034fe989f096f70a42a4551bdc282dac20c8c7b2))
* **dashboard:** order batch comparison by launch time and label inspector columns ([b3cedce](https://github.com/fxckcode/tracecage/commit/b3cedce891bcef9f3a865e0b030d71f012a5ea4b))
* **dashboard:** refresh comparison evidence live in sequential batches ([db3e809](https://github.com/fxckcode/tracecage/commit/db3e809ac596791dc8da41faadf3f821806fb76c))
* **deps:** upgrade zod to 4.6.7 ([210881e](https://github.com/fxckcode/tracecage/commit/210881e2543a4725d715467509467e2fb4960f1e))
* **deps:** upgrade zod to 4.6.7 to close the collection validation DoS advisory ([1e0aaee](https://github.com/fxckcode/tracecage/commit/1e0aaee90fb332b5c1d2743b8df3868797ac00b8))
* **fixtures:** include codex in sample scenario for README comparison ([a7e18bf](https://github.com/fxckcode/tracecage/commit/a7e18bfa62dfd505c3caae4ebbba22c669be5b59))
* **gateway:** declare the zod test dependency and workspace protocol ([2a65baa](https://github.com/fxckcode/tracecage/commit/2a65baa1790855b6ec4f0d718dfdfedaa2516975))
* group run statistics by JavaScript local date ([905e29b](https://github.com/fxckcode/tracecage/commit/905e29b25ff0088dfa17d9a97320fe2b45a0be1c))
* main does not typecheck after merging [#58](https://github.com/fxckcode/tracecage/issues/58) ([f1fe6fd](https://github.com/fxckcode/tracecage/commit/f1fe6fdeed950e1ef66606e6129c0c323aa2d5ee))
* make the sample scenario reach both MCP servers from the sandbox ([6060b55](https://github.com/fxckcode/tracecage/commit/6060b55c37650230b15915b26afaca7c8fc5111e))
* **qa:** count only server-sent invalid params as a target rejection ([48a9d86](https://github.com/fxckcode/tracecage/commit/48a9d86d11b57b711fcfe5fb162c868c125b860b))
* **qa:** do not read a path as an explicit skill invocation ([98b83ed](https://github.com/fxckcode/tracecage/commit/98b83eddf7cf24d4ee814a5a52526a96dafa371d))
* **qa:** document every controller error code and correct the QA claims ([250f15a](https://github.com/fxckcode/tracecage/commit/250f15a5d159af8ace841b922e445f066c6557e0))
* **qa:** freeze the current approved named profile per preview ([4cb3e8f](https://github.com/fxckcode/tracecage/commit/4cb3e8fb2526866fa39d01826a2c78428e518471))
* **qa:** judge expected RPC rejections consistently across samples ([916d9ed](https://github.com/fxckcode/tracecage/commit/916d9ed545dc25b24f468285efd15e92a191b0b8))
* **qa:** keep contaminated runs inconclusive, read BOM frontmatter and isolate client tests on Windows ([28cc1e9](https://github.com/fxckcode/tracecage/commit/28cc1e96ea45d7b8735b5bda3dc792e584095010))
* **qa:** let expected-error steps send schema-invalid arguments ([531e109](https://github.com/fxckcode/tracecage/commit/531e10905114c139a7596d29551a3d0f26c1ab7b))
* **qa:** parse skill frontmatter, reject hooks and name artifact errors ([f6a71b4](https://github.com/fxckcode/tracecage/commit/f6a71b4d1567cfc75ca191840a32a6b10acea80e))
* **qa:** reject a marker present before the artifact is used ([4977054](https://github.com/fxckcode/tracecage/commit/4977054cfd08c76550a9a667f671f72587e9f345))
* **qa:** release the temporary driver after session initialization ([3065f8c](https://github.com/fxckcode/tracecage/commit/3065f8cc2e2f0dac80f52c79a3c6759d96ef9575))
* **qa:** require a server restart to approve profile edits ([74c76f9](https://github.com/fxckcode/tracecage/commit/74c76f98348f4edc1926071c7b9705ad6615e97e))
* **qa:** stop reading JSON and cancel startup on termination ([a46d7b7](https://github.com/fxckcode/tracecage/commit/a46d7b7fe10223fe012dee36050446fc1743cd47))
* **qa:** validate declared 2020-12 tool schemas in the sandbox ([3359762](https://github.com/fxckcode/tracecage/commit/33597628c52e5770357620799397908c5cffa93e))
* refresh comparison evidence live ([9acd489](https://github.com/fxckcode/tracecage/commit/9acd48964e92a4756930f34bf914238e951f4bd1))
* sample scenario could not reach either MCP server ([2f7c583](https://github.com/fxckcode/tracecage/commit/2f7c583ae3306e1e56270f37b5da92cb9ff06b14))
* **scripts:** merge required status checks via PATCH ([650e0c5](https://github.com/fxckcode/tracecage/commit/650e0c51be284b51513c8df7cceca9c40c362263))
