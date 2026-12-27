import type { ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import type { PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Footer status repaint hook
// ═══════════════════════════════════════════════════════════════════════════

type FooterStatusKey = "setExtensionStatus" | "clearExtensionStatuses";
type WritableFooterDataProvider = ReadonlyFooterDataProvider & {
  setExtensionStatus?: (key: string, text: string | undefined) => void;
  clearExtensionStatuses?: () => void;
};

/**
 * Run a restoration callback without letting a broken host patch break footer
 * disposal. Internal callbacks return false when a frozen/non-configurable
 * property prevents complete restoration; external void callbacks are accepted
 * for compatibility with the existing state shape.
 */
export function runFooterStatusRepaintRestore(
  restore: (() => void) | null | undefined,
): boolean {
  if (!restore) return true;
  try {
    return (restore as () => boolean | void)() !== false;
  } catch {
    return false;
  }
}

/** Restore only our wrapper, without overwriting another extension's patch. */
function restoreMethod(
  footerData: WritableFooterDataProvider,
  key: FooterStatusKey,
  wrapped: unknown,
  original: unknown,
  originalDescriptor: PropertyDescriptor | undefined,
): boolean {
  let current: unknown;
  try {
    current = footerData[key];
  } catch {
    return false;
  }
  if (current !== wrapped) return true;

  // Reflect.set also restores the value stored by an accessor setter. The
  // descriptor operation below handles ordinary own data properties.
  try {
    Reflect.set(footerData, key, original);
  } catch {
    // Try the descriptor operations below even if assignment failed.
  }

  if (originalDescriptor) {
    try {
      if (Reflect.defineProperty(footerData, key, originalDescriptor)) {
        return true;
      }
    } catch {
      // A provider can become non-configurable after installation.
    }
  } else {
    // The host method may have been inherited from FooterDataProvider's
    // prototype. Remove our own property rather than leaving a shadow copy.
    try {
      if (Reflect.deleteProperty(footerData, key)) return true;
    } catch {
      // A sealed provider cannot have the shadow property removed.
    }
  }

  // Sealing can leave an own data property behind after its value was
  // restored. The method is usable again even though its shape cannot be
  // restored exactly. Frozen properties remain wrappers and report failure.
  try {
    return footerData[key] === original;
  } catch {
    return false;
  }
}

/** Reflect.set also handles frozen and otherwise non-writable providers. */
function setMethod(
  footerData: WritableFooterDataProvider,
  key: FooterStatusKey,
  method: unknown,
): boolean {
  try {
    return Reflect.set(footerData, key, method) && footerData[key] === method;
  } catch {
    return false;
  }
}

/** Reject accessor mutators, whose setters may bind or wrap assigned values. */
function canReplaceMethod(
  footerData: WritableFooterDataProvider,
  key: FooterStatusKey,
): boolean {
  try {
    let current: object | null = footerData;
    while (current) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (descriptor) {
        return !("get" in descriptor) && !("set" in descriptor);
      }
      current = Object.getPrototypeOf(current) as object | null;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Pi's footer callback exposes a read-only view, while the concrete runtime
 * provider also has internal status mutators. Monkey-patch those mutators only
 * when this host actually provides them and they can be replaced. A read-only
 * or frozen provider is left untouched. Another extension may replace either
 * method later; restoration deliberately preserves that replacement.
 */
export function installFooterStatusRepaintHook(
  state: PowerlineState,
  footerData: ReadonlyFooterDataProvider,
  requestImmediateStatusRender: () => void,
): void {
  const previousRestore = state.restoreFooterStatusRepaintHook;
  if (!runFooterStatusRepaintRestore(previousRestore)) {
    // Keep the old callback: a frozen provider may not have been restorable.
    state.restoreFooterStatusRepaintHook = previousRestore;
    return;
  }
  state.restoreFooterStatusRepaintHook = null;

  const writableFooterData = footerData as WritableFooterDataProvider;
  const originalSetExtensionStatus = writableFooterData.setExtensionStatus;
  if (typeof originalSetExtensionStatus !== "function") return;

  const originalClearExtensionStatuses =
    writableFooterData.clearExtensionStatuses;
  if (
    !canReplaceMethod(writableFooterData, "setExtensionStatus") ||
    (typeof originalClearExtensionStatuses === "function" &&
      !canReplaceMethod(writableFooterData, "clearExtensionStatuses"))
  ) {
    return;
  }

  const originalSetDescriptor = Object.getOwnPropertyDescriptor(
    writableFooterData,
    "setExtensionStatus",
  );
  const originalClearDescriptor = Object.getOwnPropertyDescriptor(
    writableFooterData,
    "clearExtensionStatuses",
  );
  const setExtensionStatus = originalSetExtensionStatus;

  const setExtensionStatusAndRepaint = function setExtensionStatusAndRepaint(
    this: unknown,
    key: string,
    text: string | undefined,
  ) {
    setExtensionStatus.call(this, key, text);
    requestImmediateStatusRender();
  };

  let clearExtensionStatusesAndRepaint: (() => void) | null = null;
  if (typeof originalClearExtensionStatuses === "function") {
    const clearExtensionStatuses = originalClearExtensionStatuses;
    clearExtensionStatusesAndRepaint =
      function clearExtensionStatusesAndRepaint(this: unknown) {
        clearExtensionStatuses.call(this);
        requestImmediateStatusRender();
      };
  }

  const restore = (): boolean => {
    const setRestored = restoreMethod(
      writableFooterData,
      "setExtensionStatus",
      setExtensionStatusAndRepaint,
      setExtensionStatus,
      originalSetDescriptor,
    );
    const clearWrapper = clearExtensionStatusesAndRepaint;
    const clearRestored = clearWrapper
      ? restoreMethod(
          writableFooterData,
          "clearExtensionStatuses",
          clearWrapper,
          originalClearExtensionStatuses,
          originalClearDescriptor,
        )
      : true;
    return setRestored && clearRestored;
  };

  const rollback = () => {
    const restored = restore();
    state.restoreFooterStatusRepaintHook = restored ? null : restore;
  };

  if (
    !setMethod(
      writableFooterData,
      "setExtensionStatus",
      setExtensionStatusAndRepaint,
    )
  ) {
    rollback();
    return;
  }

  if (
    clearExtensionStatusesAndRepaint &&
    !setMethod(
      writableFooterData,
      "clearExtensionStatuses",
      clearExtensionStatusesAndRepaint,
    )
  ) {
    rollback();
    return;
  }

  state.restoreFooterStatusRepaintHook = restore;
}
