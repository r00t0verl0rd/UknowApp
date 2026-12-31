import { createEffect, createSignal } from "solid-js";
import { layoutCompactAttachments } from "../services/attachmentLayout.js";
import {
  persistentViewValue,
  readScrollPositions,
  savePersistentViewValue,
  viewAccountKey,
} from "../../../shared/services/viewSession.js";

// Recompute for structural changes, a converted preview's decoded ratio,
// or a genuine pane width/breakpoint change.
function fitAttachmentGroups(history, groups, pendingLayouts) {
  const historyStyle = getComputedStyle(history);
  const available = history.clientWidth - parseFloat(historyStyle.paddingLeft) - parseFloat(historyStyle.paddingRight);
  if (!(available > 0)) return;
  const mobile = matchMedia("(max-width: 760px)").matches;
  const updates = [];
  const set = (element, key, value) => {
    if (element.style.getPropertyValue(key) === value) return;
    if (value) element.style.setProperty(key, value);
    else element.style.removeProperty(key);
  };
  for (const group of groups) {
    if (!group.isConnected) continue;
    const gallery = group.querySelector(":scope > .chat-attachment-grid");
    const single = !gallery && group.matches('.chat-single-attachment[data-attachment-available="true"]');
    if (!gallery && !single) continue;
    const cards = single ? [group] : [...gallery.children];
    const groupStyle = getComputedStyle(group);
    const inset = parseFloat(groupStyle.paddingLeft) + parseFloat(groupStyle.paddingRight)
      + parseFloat(groupStyle.borderLeftWidth) + parseFloat(groupStyle.borderRightWidth);
    // Phone bubbles keep a small side gutter and never span the entire history.
    const limit = Math.min(840, (mobile ? Math.floor(available * .96) : available) - inset);
    const style = getComputedStyle(gallery || group);
    const target = (parseFloat(style.getPropertyValue("--attachment-media-height")) || 180) +
      (parseFloat(style.getPropertyValue("--attachment-reclaimed-height")) || 36);
    const gap = parseFloat(style.columnGap) || 0;
    const header = group.querySelector(single ? ":scope > .message-content > .message-topline" : ":scope > .chat-attachment-group-heading");
    const tools = header?.querySelector(".message-tools");
    const sender = header?.querySelector(":scope > b");
    const nameRange = document.createRange();
    // Measuring the outer block includes its existing assigned width.
    // Use the innermost text wrapper so decoded RAW cards and native PNG
    // cards converge to the same header minimum regardless of old geometry.
    const nameContent = sender?.querySelector(".fit-text-content");
    if (sender) nameRange.selectNodeContents(nameContent || sender);
    // A fitted name is narrower than its natural width; the card minimum must not shrink with it.
    const nameWidth = nameContent?.dataset.naturalWidth ? Number(nameContent.dataset.naturalWidth) : nameRange.getBoundingClientRect().width;
    const minimum = (tools?.getBoundingClientRect().width || 0) +
      (sender ? (single ? Math.min(92, nameWidth) : nameWidth) : 0) + (single ? 8 : 16);
    const ratios = cards.map(card => {
      const decoded = Number(card.querySelector(".chat-media-frame[data-decoded-layout-ratio]")?.dataset.decodedLayoutRatio);
      return Number.isFinite(decoded) && decoded > 0 ? decoded :
        Number(card.style.getPropertyValue("--card-layout-ratio")) || 1.4;
    });
    // Server confirmations may enrich dimensions one file at a time. Keep
    // the same batch geometry until its last upload completes (resize still works).
    const pending = !single && group.dataset.sendPending === "true";
    let frozen = pendingLayouts.get(group);
    if (pending && (!frozen || frozen.ratios.length !== ratios.length)) {
      frozen = { ratios, minimum };
      pendingLayouts.set(group, frozen);
    } else if (!pending) {
      pendingLayouts.delete(group);
      frozen = undefined;
    }
    const layout = layoutCompactAttachments(frozen?.ratios || ratios, limit, gap, frozen?.minimum ?? minimum, target);
    updates.push({ group, gallery, cards, inset, layout, single });
  }
  for (const { group, gallery, cards, inset, layout, single } of updates) {
    const width = layout?.width;
    set(group, single ? "--attachment-card-width" : "--attachment-group-width", width ? (width + inset) + "px" : "");
    if (gallery) set(gallery, "--attachment-row-width", width ? width + "px" : "");
    cards.forEach((card, index) => {
      const tile = layout?.tiles[index];
      set(card, "--attachment-tile-width", tile ? tile.width + "px" : "");
      set(card, "--attachment-tile-height", tile ? tile.height + "px" : "");
      set(card, "--attachment-tile-trailing", tile?.trailing ? tile.trailing + "px" : "");
    });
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
      let attachmentLayoutKey = "";
      const dirtyGroups = new Set();
      const pendingLayouts = new WeakMap();
      const markAllGroups = () => {
        for (const row of history.children) {
          if (row.matches(".chat-attachment-group, .chat-single-attachment")) dirtyGroups.add(row);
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
        const nextLayoutKey = [history.clientWidth,
          matchMedia("(max-width: 760px)").matches,
          matchMedia("(max-width: 1024px), (pointer: coarse)").matches].join(":");
        if (attachmentLayoutKey !== nextLayoutKey) {
          attachmentLayoutKey = nextLayoutKey;
          markAllGroups();
        }
        if (dirtyGroups.size) {
          fitAttachmentGroups(history, dirtyGroups, pendingLayouts);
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
          appliedTop = history.scrollTop;
          if (releasePending) {
            protectedPosition = false;
            releasePending = false;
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
        // The native scroll event already captures the new anchor. Only read
        // geometry here when a pending layout correction must be cancelled.
        if (!frame && !protectedPosition && !forced) return;
        if (frame) window.cancelAnimationFrame(frame);
        frame = 0;
        protectedPosition = false;
        releasePending = false;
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
        // Synchronous localStorage writes must not interrupt a swipe.
        window.clearTimeout(captureTimer);
        captureTimer = window.setTimeout(() => {
          captureTimer = 0;
          persist();
        }, 180);
      };
      holdPosition = () => {
        if (!initialized || !current()) return () => {};
        if (!viewing) position = readPosition() || position;
        if (!position) return () => {};
        viewing = true;
        protectedPosition = true;
        releasePending = false;
        forced = false;
        followBottom = false;
        position = { ...position, bottom: false };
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
        if (source) holdPosition()();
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
              if (record.target === history) {
                rowsChanged = true;
                for (const row of record.addedNodes) {
                  if (row.nodeType === 1 && row.matches(".chat-attachment-group, .chat-single-attachment")) dirtyGroups.add(row);
                }
              }
              else {
                const group = record.target.closest?.(".chat-attachment-group, .chat-single-attachment");
                if (group && (record.attributeName === "data-send-pending" || record.attributeName === "data-decoded-layout-ratio" || record.target.classList.contains("chat-attachment-grid") ||
                    (group.classList.contains("chat-single-attachment") &&
                      (record.target === group || record.target.classList.contains("message-tools") ||
                       record.target.classList.contains("message-content") ||
                       record.target.classList.contains("chat-attachment-visual") ||
                       record.attributeName === "data-attachment-available")))) dirtyGroups.add(group);
              }
            }
            if (rowsChanged) observeRows();
            if (rowsChanged || dirtyGroups.size) scheduleLatest();
          })
        : null;
      history.addEventListener("scroll", handleScroll, { passive: true });
      for (const event of scrollInputs) history.addEventListener(event, resumeScroll, { passive: true });
      history.addEventListener("click", preserveNativeAction, true);
      history.addEventListener("contextmenu", preserveNativeAction, true);
      resizeObserver?.observe(history);
      mutationObserver?.observe(history, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-attachment-available", "data-send-pending", "data-decoded-layout-ratio"] });
      const onAttachmentViewportChange = () => scheduleLatest();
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
    hold: () => holdPosition(),
    schedule: () => schedulePosition(),
    scrollToLatest: () => requestLatestScroll(),
    setUnreadAnchor: (anchor) => { unreadAnchor = anchor; },
    get showLatest() { return showLatest(); },
    get positionReady() {
      return positionedKey() === positionName(activeChatKey(), options.chatState.messageFilter);
    },
  };
}
