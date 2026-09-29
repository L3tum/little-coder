import type { ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import type { PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Footer status repaint hook
// ═══════════════════════════════════════════════════════════════════════════

export function installFooterStatusRepaintHook(
  state: PowerlineState,
  footerData: ReadonlyFooterDataProvider,
  requestImmediateStatusRender: () => void,
): void {
  state.restoreFooterStatusRepaintHook?.();
  state.restoreFooterStatusRepaintHook = null;

  const writableFooterData = footerData as ReadonlyFooterDataProvider & {
    setExtensionStatus?: (key: string, text: string | undefined) => void;
    clearExtensionStatuses?: () => void;
  };
  if (typeof writableFooterData.setExtensionStatus !== "function") return;

  const originalSetExtensionStatus = writableFooterData.setExtensionStatus;
  const originalClearExtensionStatuses =
    writableFooterData.clearExtensionStatuses;
  const setExtensionStatusAndRepaint = function setExtensionStatusAndRepaint(
    this: unknown,
    key: string,
    text: string | undefined,
  ) {
    originalSetExtensionStatus!.call(this, key, text);
    requestImmediateStatusRender();
  };
  writableFooterData.setExtensionStatus = setExtensionStatusAndRepaint;

  let clearExtensionStatusesAndRepaint: (() => void) | null = null;
  if (typeof originalClearExtensionStatuses === "function") {
    clearExtensionStatusesAndRepaint =
      function clearExtensionStatusesAndRepaint(this: unknown) {
        originalClearExtensionStatuses!.call(this);
        requestImmediateStatusRender();
      };
    writableFooterData.clearExtensionStatuses =
      clearExtensionStatusesAndRepaint;
  }

  state.restoreFooterStatusRepaintHook = () => {
    if (
      writableFooterData.setExtensionStatus === setExtensionStatusAndRepaint
    ) {
      writableFooterData.setExtensionStatus = originalSetExtensionStatus;
    }
    if (
      clearExtensionStatusesAndRepaint &&
      writableFooterData.clearExtensionStatuses ===
        clearExtensionStatusesAndRepaint
    ) {
      writableFooterData.clearExtensionStatuses =
        originalClearExtensionStatuses;
    }
  };
}
