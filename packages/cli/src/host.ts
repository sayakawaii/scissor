/**
 * Library entry (`@scissor/cli/host`) for other hosts of the engine, e.g. the
 * desktop app's main process: the self-update supervisor loop and gate, and
 * the local voice engines. Nothing here touches the terminal unless the
 * caller leaves `log` at its default.
 */
export {
  BUILD_VERIFY_DESCRIPTION,
  FULL_VERIFY_DESCRIPTION,
  runSupervisor,
  type ChildRunInfo,
  type SupervisorOptions,
} from "./self/supervisor.js";
export { verifyBuild, verifyEval, verifySelfUpdate, type VerifyResult } from "./self/verify.js";
export { getHead, rollbackTo } from "./self/checkpoint.js";
export { RESTART_EXIT_CODE } from "./self/repo.js";
export {
  MacSayTtsProvider,
  resolveVoiceEngine,
  speakableText,
  type SttProvider,
  type SttResult,
  type TtsProvider,
  type VoiceEngine,
} from "./voice/index.js";
