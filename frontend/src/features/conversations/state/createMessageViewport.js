import { createEffect, createSignal } from "solid-js";
import {
  persistentViewValue,
  readScrollPositions,
  savePersistentViewValue,
  viewAccountKey,
} from "../../../shared/services/viewSession.js";

// Flex wrapping alone retains unused space in a shrink-to-fit container.
// Pack the same intrinsic tile widths against the available history width,
// then give the desktop gallery only the width of its longest actual row.
function fitAttachmentGroups(history, groups) {
  const historyStyle = getComputedStyle(history);
  const available = history.clientWidth - parseFloat(historyStyle.paddingLeft) - parseFloat(historyStyle.paddingRight);
  if (!(available > 0)) return;
  const mobile = matchMedia("(max-width: 760px)").matches;
  const updates = [];
  for (const group of groups) {
    if (!group.isConnected) continue;
    const gallery = group.querySelector(":scope > .chat-attachment-carousel");
    if (!gallery) continue;
    if (mobile) {
      updates.push([gallery, ""]);
      continue;
    }
    const groupStyle = getComputedStyle(group);
    const limit = available - parseFloat(groupStyle.paddingLeft) - parseFloat(groupStyle.paddingRight)
      - parseFloat(groupStyle.borderLeftWidth) - parseFloat(groupStyle.borderRightWidth);
    const gap = parseFloat(getComputedStyle(gallery).columnGap) || 0;
    let row = 0, widest = 0;
    for (const tile of gallery.children) {
      const visual = tile.querySelector(".chat-attachment-visual");
      if (!visual) continue;
      const height = visual.getBoundingClientRect().height;
      if (!(height > 0) || !(limit > 0)) continue;
      const ratio = Number(tile.style.getPropertyValue("--card-preview-ratio")) || 1.4;
      const width = Math.min(limit, Math.max(96, height * ratio + 14));
      if (row && row + gap + width > limit + 0.01) {
        widest = Math.max(widest, row);
        row = 0;
      }
      row += (row ? gap : 0) + width;
    }
    widest = Math.max(widest, row);
    // Round up to leave room for subpixel layout at browser zoom levels.
    updates.push([gallery, widest > 0 ? Math.min(limit, Math.ceil(widest)) + "px" : ""]);
  }
  for (const [gallery, width] of updates) {
    if (gallery.style.getPropertyValue("--attachment-row-width") === width) continue;
    if (width) gallery.style.setProperty("--attachment-row-width", width);
    else gallery.style.removeProperty("--attachment-row-width");
  }
}

export function createMessageViewport(options, activeChatKey, openingRequest) {
  const [positionedKey, setPositionedKey] = createSignal("");
  const [showLatest, setShowLatest] = createSignal(false);
  let unreadAnchor = null;
  let capturePosition = () => {};
  let schedulePosition = () => {};
  let requestLatestScroll = () => {};
  let holdPosition = () => () => {};
  const positionName = (key, filter) => `messages:${key}${filter === "all" ? "" : ":" + filter}`;
  const savedPosition = (key, filter) => {
    const name = positionName(key, filter);
    const accountId = viewAccountKey(options.profile);
    return persistentViewValue(accountId, name, readScrollPositions(accountId, "chats")[name]);
  };
  createEffect(
    () => [
      options.chatState.selectedChat?.id,
      options.chatState.selectedChat?.type,
      options.chatState.messageFilter,
      options.chatState.messagesViewportRef.current,
    ],
    () => {
      const history = options.chatState.messagesViewportRef.current;
      const key = activeChatKey();
      if (!history || !key) return;
      const filter = options.chatState.messageFilter;
      const name = positionName(key, filter);
      const userId = viewAccountKey(options.profile);
      const saved = savedPosition(key, filter);
      let position = saved;
      let initialized = false;
      let followBottom = false;
      let forced = false;
      let frame = 0;
      let captureTimer = 0;
      let appliedTop = null;
      let viewing = false;
      let protectedPosition = false;
      let releasePending = false;
      let layoutWidth = history.clientWidth;
      let layoutHeight = history.clientHeight;
      let ribbon = null;
      let ribbonLeft = 0;
      let attachmentLayoutWidth = -1;
      const dirtyGroups = new Set();
      const markAllGroups = () => {
        for (const row of history.children) {
          if (row.classList.contains("chat-attachment-group")) dirtyGroups.add(row);
        }
      };
      const markGroup = event => {
        const group = event.target.closest?.(".chat-attachment-group");
        if (group) {
          dirtyGroups.add(group);
          scheduleLatest();
        }
      };
      const current = () => history.isConnected && history.clientHeight > 0 &&
        history.dataset.viewScrollKey === key && activeChatKey() === key &&
        options.chatState.messageFilter === filter;
      const distanceToLatest = () => Math.max(0,
        history.scrollHeight - history.scrollTop - history.clientHeight);
      const findRow = id => /^message:\d+$/.test(id || "") &&
        history.querySelector(`[data-view-anchor="${id}"]`);
      const readPosition = () => {
        const bounds = history.getBoundingClientRect();
        const rows = history.children;
        let low = 0;
        let high = rows.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (rows[mid].getBoundingClientRect().bottom <= bounds.top) low = mid + 1;
          else high = mid;
        }
        const row = rows[low]?.dataset.viewAnchor ? rows[low] : rows[low + 1];
        const id = row?.dataset.viewAnchor;
        if (!/^message:\d+$/.test(id || "")) return null;
        return {
          top: Math.max(0, history.scrollTop),
          bottom: followBottom,
          anchor: { id, offset: row.getBoundingClientRect().top - bounds.top },
        };
      };
      const persist = () => {
        if (initialized && position) savePersistentViewValue(userId, name, position);
      };
      const capture = () => {
        if (initialized && current() && !protectedPosition) {
          // Не меняем якорь из-за временного сдвига разметки.
          if (appliedTop === null || Math.abs(history.scrollTop - appliedTop) > 1) {
            followBottom = distanceToLatest() <= 24;
            position = readPosition() || position;
            appliedTop = history.scrollTop;
          }
        }
        persist();
      };
      const apply = () => {
        frame = 0;
        if (!current()) return;
        if (attachmentLayoutWidth !== history.clientWidth) {
          attachmentLayoutWidth = history.clientWidth;
          markAllGroups();
        }
        if (dirtyGroups.size) {
          fitAttachmentGroups(history, dirtyGroups);
          dirtyGroups.clear();
        }
        if (!initialized) {
          const pending = openingRequest();
          const request = pending?.key === key ? pending : null;
          const row = findRow(saved?.anchor?.id);
          // Показываем кеш только при наличии сохранённого якоря или последней страницы.
          const cachedPositionReady = request?.hasCache &&
            (!saved || saved.bottom === true || row);
          if (request && !request.windowReady && !cachedPositionReady) return;
          if (options.chatState.messagesLoading && !request) return;
          const unreadRow = unreadAnchor?.key === key &&
            findRow("message:" + unreadAnchor.id);
          if (forced || saved?.bottom === true || (!saved && !unreadRow)) {
            followBottom = true;
            history.scrollTop = history.scrollHeight;
          } else if (saved) {
            history.scrollTop = row ? history.scrollTop + row.getBoundingClientRect().top -
              history.getBoundingClientRect().top - (saved.anchor.offset || 0) : saved.top;
            // Старые позиции могли не содержать признак конца чата.
            followBottom = saved.bottom == null && distanceToLatest() <= 2;
          } else if (unreadRow) {
            history.scrollTop += unreadRow.getBoundingClientRect().top -
              history.getBoundingClientRect().top;
          }
          if (unreadAnchor?.key === key) unreadAnchor = null;
          initialized = true;
          forced = false;
          appliedTop = history.scrollTop;
          position = !followBottom && row && saved?.anchor
            ? { ...saved, top: history.scrollTop, bottom: false }
            : readPosition() || position;
          setPositionedKey(name);
        } else if (protectedPosition) {
          // A modal/OS presentation can clamp scrollTop during rotation.
          // Preserve the original logical row, even when it temporarily
          // cannot fit at its saved offset.
          const row = findRow(position?.anchor?.id);
          const desired = row ? history.scrollTop + row.getBoundingClientRect().top -
            history.getBoundingClientRect().top - position.anchor.offset : position?.top;
          if (Number.isFinite(desired) && Math.abs(history.scrollTop - desired) > 0.5) history.scrollTop = desired;
          if (ribbon?.isConnected && Math.abs(ribbon.scrollLeft - ribbonLeft) > 1) ribbon.scrollLeft = ribbonLeft;
          appliedTop = history.scrollTop;
          if (releasePending) {
            protectedPosition = false;
            releasePending = false;
            ribbon = null;
          }
        } else if (forced || followBottom) {
          history.scrollTop = history.scrollHeight;
          followBottom = true;
          forced = false;
          appliedTop = history.scrollTop;
          position = readPosition() || position;
        } else {
          const row = findRow(position?.anchor?.id);
          if (row) {
            const delta = row.getBoundingClientRect().top -
              history.getBoundingClientRect().top - position.anchor.offset;
            if (Math.abs(delta) > 0.5) history.scrollTop += delta;
          } else {
            position = readPosition() || position;
          }
          appliedTop = history.scrollTop;
        }
        layoutWidth = history.clientWidth;
        layoutHeight = history.clientHeight;
        setShowLatest(distanceToLatest() > 24);
      };
      const scheduleLatest = (force = false) => {
        if (force && !viewing) {
          protectedPosition = false;
          releasePending = false;
          ribbon = null;
          forced = true;
          followBottom = true;
        }
        if (!frame) frame = window.requestAnimationFrame(apply);
      };
      // A genuine user scroll takes precedence over a queued layout correction.
      // Ignore synthetic input and the background while a viewer owns focus.
      const resumeScroll = event => {
        if (!event.isTrusted || !initialized || !current() || viewing) return;
        if (event.type === "keydown" && !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
        if (event.type === "keydown" && event.target !== history) return;
        if (event.type === "wheel" && Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
        if (event.type === "touchmove" && event.target.closest?.(".chat-attachment-carousel")) return;
        if (frame) window.cancelAnimationFrame(frame);
        frame = 0;
        protectedPosition = false;
        releasePending = false;
        ribbon = null;
        forced = false;
        followBottom = distanceToLatest() <= 24;
        position = readPosition() || position;
        appliedTop = history.scrollTop;
        layoutWidth = history.clientWidth;
        layoutHeight = history.clientHeight;
      };
      const scrollInputs = ["wheel", "touchmove", "keydown"];
      const handleScroll = () => {
        if (!initialized || !current()) return;
        if (protectedPosition || history.clientWidth !== layoutWidth || history.clientHeight !== layoutHeight) {
          scheduleLatest();
          return;
        }
        if (!forced && (appliedTop === null || Math.abs(history.scrollTop - appliedTop) > 1)) {
          followBottom = distanceToLatest() <= 24;
          position = readPosition() || position;
          appliedTop = history.scrollTop;
        }
        setShowLatest(distanceToLatest() > 24);
        if (!captureTimer) captureTimer = window.setTimeout(() => {
          captureTimer = 0;
          persist();
        }, 100);
      };
      holdPosition = source => {
        if (!initialized || !current()) return () => {};
        if (!viewing) position = readPosition() || position;
        if (!position) return () => {};
        viewing = true;
        protectedPosition = true;
        releasePending = false;
        forced = false;
        followBottom = false;
        position = { ...position, bottom: false };
        ribbon = source?.closest(".chat-attachment-carousel") ||
          source?.closest(".chat-attachment-group")?.querySelector(".chat-attachment-carousel") || null;
        ribbonLeft = ribbon?.scrollLeft || 0;
        persist();
        return () => {
          viewing = false;
          // Restore once after the dialog is removed. Later layout changes
          // use the ordinary anchor path; no permanent scroll lock.
          releasePending = true;
          if (current()) scheduleLatest();
        };
      };
      // A direct native download/context menu needs the same anchor, but must
      // not prevent the browser's default action or fetch a second copy.
      const preserveNativeAction = event => {
        if (viewing || !event.isTrusted || !(event.target instanceof Element)) return;
        const source = event.target.closest(event.type === "click" ? 'a[download]:not([role="button"])' : ".chat-attachment-visual, a[download]");
        if (source) holdPosition(source)();
      };
      // Отслеживаем высоту всех сообщений после загрузки медиа.
      const resizeObserver = typeof ResizeObserver === "function"
        ? new ResizeObserver(() => scheduleLatest())
        : null;
      const observed = new Set();
      const observeRows = () => {
        if (!resizeObserver) return;
        const rows = new Set(history.children);
        for (const row of observed) {
          if (!rows.has(row)) {
            resizeObserver.unobserve(row);
            observed.delete(row);
          }
        }
        for (const row of rows) {
          if (!observed.has(row)) {
            resizeObserver.observe(row);
            observed.add(row);
          }
        }
      };
      const mutationObserver = typeof MutationObserver === "function"
        ? new MutationObserver(records => {
            let rowsChanged = false;
            for (const record of records) {
              if (record.target === history) rowsChanged = true;
              else {
                const group = record.target.closest?.(".chat-attachment-group");
                if (group && record.target.classList.contains("chat-attachment-carousel")) dirtyGroups.add(group);
              }
            }
            if (rowsChanged) {
              observeRows();
              markAllGroups();
            }
            if (rowsChanged || dirtyGroups.size) scheduleLatest();
          })
        : null;
      history.addEventListener("scroll", handleScroll, { passive: true });
      for (const event of scrollInputs) history.addEventListener(event, resumeScroll, { passive: true });
      history.addEventListener("click", preserveNativeAction, true);
      history.addEventListener("contextmenu", preserveNativeAction, true);
      resizeObserver?.observe(history);
      mutationObserver?.observe(history, { childList: true, subtree: true });
      history.addEventListener("attachment-preview-ratio", markGroup);
      const onAttachmentViewportChange = () => {
        markAllGroups();
        scheduleLatest();
      };
      window.addEventListener("resize", onAttachmentViewportChange, { passive: true });
      observeRows();
      capturePosition = capture;
      schedulePosition = scheduleLatest;
      requestLatestScroll = () => scheduleLatest(true);
      const onVisibilityChange = () => {
        if (document.hidden) capture();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("pagehide", capture);
      scheduleLatest();
      return () => {
        if (frame) window.cancelAnimationFrame(frame);
        window.clearTimeout(captureTimer);
        capture();
        setPositionedKey("");
        setShowLatest(false);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("pagehide", capture);
        history.removeEventListener("scroll", handleScroll);
        for (const event of scrollInputs) history.removeEventListener(event, resumeScroll);
        history.removeEventListener("click", preserveNativeAction, true);
        history.removeEventListener("contextmenu", preserveNativeAction, true);
        history.removeEventListener("attachment-preview-ratio", markGroup);
        window.removeEventListener("resize", onAttachmentViewportChange);
        holdPosition = () => () => {};
        resizeObserver?.disconnect();
        mutationObserver?.disconnect();
        capturePosition = () => {};
        schedulePosition = () => {};
        requestLatestScroll = () => {};
      };
    },
  );
  return {
    savedPosition,
    capture: () => capturePosition(),
    hold: source => holdPosition(source),
    schedule: () => schedulePosition(),
    scrollToLatest: () => requestLatestScroll(),
    setUnreadAnchor: (anchor) => { unreadAnchor = anchor; },
    get showLatest() { return showLatest(); },
    get positionReady() {
      return positionedKey() === positionName(activeChatKey(), options.chatState.messageFilter);
    },
  };
}
