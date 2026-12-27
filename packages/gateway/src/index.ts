/** @tracecage/gateway — explicit MCP gateway between sandboxed agents and MCP servers. */
export { bridge } from "./bridge.js";
export { type GatewayConfig, fileSink, recorderFor, upstreamFor } from "./config.js";
export { serveHttp } from "./http.js";
export { type Emit, Recorder } from "./recorder.js";
export {
  EVENTS_FILE,
  GATEWAY_BUNDLE,
  GATEWAY_CONFIG,
  type GatewayPlan,
  buildGatewayBundle,
  buildQaDriverBundle,
  planGateway,
} from "./plan.js";
export {
  anthropicHandler,
  responsesHandler,
  toolSpec,
  type ScriptedTool,
} from "./scripted-model.js";
