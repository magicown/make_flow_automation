// ============================================================
// page_bridge.js (MAIN world)
//   - 페이지의 React/Slate 인스턴스에 직접 접근
//   - content.js(ISOLATED)와는 CustomEvent로 통신
// ============================================================
console.log('[FlowHelper] page_bridge loaded (MAIN world)');

(function() {
  // ---------- Slate editor 인스턴스 찾기 ----------
  // React Fiber를 거슬러 올라가며 editor 객체를 가진 노드를 찾음.
  function getSlateEditor() {
    const dom = document.querySelector('div[data-slate-editor="true"]');
    if (!dom) return null;
    const fiberKey = Object.keys(dom).find(k => k.startsWith('__reactFiber'));
    if (!fiberKey) return null;

    let fiber = dom[fiberKey];
    for (let i = 0; i < 30 && fiber; i++) {
      const props = fiber.memoizedProps || fiber.pendingProps || {};
      if (props.editor && props.editor.children) return props.editor;

      // useState/useReducer hook에 들어있는 경우도 탐색
      let state = fiber.memoizedState;
      while (state) {
        if (state.memoizedState && state.memoizedState.editor) {
          return state.memoizedState.editor;
        }
        if (state.queue && state.queue.lastRenderedState && state.queue.lastRenderedState.editor) {
          return state.queue.lastRenderedState.editor;
        }
        state = state.next;
      }
      fiber = fiber.return;
    }
    return null;
  }

  // ---------- 에디터 비우기 ----------
  function clearEditor() {
    const editor = getSlateEditor();
    if (!editor) return { ok: false, error: 'no slate editor' };
    try {
      // Slate 표준: 전체 선택 후 삭제
      const start = { path: [0, 0], offset: 0 };
      const lastP = editor.children.length - 1;
      const lastC = editor.children[lastP].children.length - 1;
      const lastText = editor.children[lastP].children[lastC].text || '';
      const end = { path: [lastP, lastC], offset: lastText.length };
      editor.select({ anchor: start, focus: end });
      editor.deleteFragment();
      editor.onChange();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ---------- 텍스트 삽입 ----------
  // Slate의 insertText API를 직접 호출하면 React state가 정상 갱신됨
  function insertText(text) {
    const editor = getSlateEditor();
    if (!editor) return { ok: false, error: 'no slate editor' };
    try {
      editor.insertText(text);
      editor.onChange();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ---------- 잔여 @ 문자 제거 ----------
  // 에셋 팝업이 닫힌 뒤 에디터에 "@" 글자만 남는 경우가 있어서 청소
  function removeStrayAt() {
    const editor = getSlateEditor();
    if (!editor) return { ok: false, error: 'no slate editor' };
    try {
      let removed = 0;
      for (let p = 0; p < editor.children.length; p++) {
        const para = editor.children[p];
        if (!para.children) continue;
        for (let i = para.children.length - 1; i >= 0; i--) {
          const child = para.children[i];
          // 일반 텍스트 노드만 (멘션 element는 건드리지 않음)
          if (child.text !== undefined && child.type === undefined) {
            let text = child.text;
            while (text.includes('@')) {
              const offset = text.indexOf('@');
              editor.apply({ type: 'remove_text', path: [p, i], offset, text: '@' });
              removed++;
              text = editor.children[p].children[i].text;
            }
          }
        }
      }
      if (removed > 0) editor.onChange();
      return { ok: true, removed };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ---------- 끝에서 N글자 삭제 (잉여 문자 정리용) ----------
  // 자동완성/자동제안 등으로 본문 끝에 붙은 잉여 문자를 제거
  // 마지막 텍스트 노드부터 거꾸로 N글자만큼 삭제 (멘션 element는 건드리지 않음)
  function deleteTail(count) {
    const editor = getSlateEditor();
    if (!editor) return { ok: false, error: 'no slate editor' };
    if (!count || count <= 0) return { ok: true, deleted: 0 };
    try {
      let remaining = count;
      let deleted = 0;
      // 마지막 paragraph부터 거꾸로 탐색
      for (let p = editor.children.length - 1; p >= 0 && remaining > 0; p--) {
        const para = editor.children[p];
        if (!para.children) continue;
        for (let i = para.children.length - 1; i >= 0 && remaining > 0; i--) {
          const child = para.children[i];
          // 일반 텍스트 노드만 (멘션 element는 건드리지 않음)
          if (child.text !== undefined && child.type === undefined) {
            const text = child.text || '';
            if (text.length === 0) continue;
            const cut = Math.min(remaining, text.length);
            const offset = text.length - cut;
            editor.apply({
              type: 'remove_text',
              path: [p, i],
              offset,
              text: text.slice(offset)
            });
            remaining -= cut;
            deleted += cut;
          }
        }
      }
      if (deleted > 0) editor.onChange();
      return { ok: true, deleted };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ---------- 에디터 텍스트 읽기 (검증용) ----------
  function getEditorText() {
    const editor = getSlateEditor();
    if (!editor) return { ok: false, error: 'no slate editor' };
    try {
      const text = editor.children
        .map(p => (p.children || []).map(c => c.text || (c.name || '')).join(''))
        .join('\n');
      return { ok: true, text };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ============================================================
  // 메시지 라우터: content.js가 CustomEvent로 명령을 보냄
  // ============================================================
  document.addEventListener('__fh_cmd', (e) => {
    const { id, cmd, args } = e.detail || {};
    let result;
    try {
      switch (cmd) {
        case 'clear':       result = clearEditor(); break;
        case 'insert':      result = insertText(args.text); break;
        case 'removeAt':    result = removeStrayAt(); break;
        case 'deleteTail':  result = deleteTail(args.count); break;
        case 'getText':     result = getEditorText(); break;
        case 'ping':        result = { ok: true, hasEditor: !!getSlateEditor() }; break;
        default:            result = { ok: false, error: 'unknown cmd: ' + cmd };
      }
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    document.dispatchEvent(new CustomEvent('__fh_result', { detail: { id, result } }));
  });
})();
