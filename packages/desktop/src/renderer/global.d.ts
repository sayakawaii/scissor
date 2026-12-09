import type { ScissorBridge } from "../shared/bridge.js";

declare global {
  interface Window {
    scissor: ScissorBridge;
  }
}

export {};
