// wf-history.js — pure snapshot history for the workflow editor document.
// Classic script (CSP: no modules, no inline code) exposing window.WfHistory.
// No DOM access — unit-testable anywhere (see www/workflow.test.ts).
//
// Model: the editor keeps a LIVE document object (mutated in place by user
// actions). History stores deep CLONES of committed documents:
//   - commit(doc)  — called after each committed change; pushes the PREVIOUS
//                    committed snapshot when the doc actually changed
//   - undo()/redo() — return a CLONE of the restored document (or null)
// Text-field typing syncs the live doc without committing; the field's
// `change` event (blur / Enter) is the commit point.

(function () {
  "use strict";

  /**
   * Clone a JSON-compatible document snapshot.
   * @template T
   * @param {T} v
   * @returns {T}
   */
  const clone = (v) => JSON.parse(JSON.stringify(v));

  class WfHistory {
    /**
     * @param {{cap?: number}} [options]
     */
    constructor(options) {
      const o = options || {};
      this.cap =
        typeof o.cap === "number" && o.cap >= 1 ? Math.floor(o.cap) : 100;
      /** @type {object[]} */
      this.past = [];
      /** @type {object[]} */
      this.future = [];
      /** @type {object|null} */
      this.current = null;
    }

    /**
     * Set the starting document and clear all history (opening an existing
     * workflow or loading a starter template resets the stacks).
     * @param {object|null} doc
     */
    reset(doc) {
      this.past = [];
      this.future = [];
      this.current = clone(doc || null);
    }

    get canUndo() {
      return this.past.length > 0;
    }

    get canRedo() {
      return this.future.length > 0;
    }

    /**
     * Record a committed change to the live document.
     * @param {object} doc the current live document
     * @returns {boolean} true when a snapshot was pushed, false for a no-op
     */
    commit(doc) {
      if (!this.current) return false;
      if (JSON.stringify(doc) === JSON.stringify(this.current)) {
        return false;
      }
      this.past.push(this.current);
      if (this.past.length > this.cap) this.past.shift();
      this.future = [];
      this.current = clone(doc);
      return true;
    }

    /**
     * @returns {object|null} clone of the restored document, or null
     */
    undo() {
      if (this.past.length === 0 || !this.current) return null;
      const restored = this.past.pop();
      if (!restored) return null;
      this.future.unshift(this.current);
      this.current = restored;
      return clone(restored);
    }

    /**
     * @returns {object|null} clone of the restored document, or null
     */
    redo() {
      if (this.future.length === 0 || !this.current) return null;
      const restored = this.future.shift();
      if (!restored) return null;
      this.past.push(this.current);
      if (this.past.length > this.cap) this.past.shift();
      this.current = restored;
      return clone(restored);
    }
  }

  window.WfHistory = WfHistory;
})();
