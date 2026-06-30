// ============================================================
// content.js (ISOLATED world) — v8.0
//   - 사이드패널 ↔ Flow 페이지의 자동화 메인 로직
//   - Slate 조작은 page_bridge.js(MAIN world)에 위임
//   - 진행률은 originalIndex 기준 (옵션 2)
//   - v6.0: 에셋 선택 시 확장자 제거 정확매칭 + "프롬프트에 추가" 버튼 클릭
//   - v6.1: 에셋 후보 수집을 role="option" + img alt 기반으로 변경
//   - v6.1.1: 본편/에셋 프롬프트 본문을 청크(4글자) 단위 타이핑 입력으로 변경
//   - v6.1.2: 에셋 검색 시 NFC/NFD 양쪽 시도 + 정규화 비교 (macOS 한글 파일명 대응)
//   - v6.1.3: 다운로드 파일명에서 공백 유지 (언더바 치환 제거)
//   - v7.0: 타임아웃 20분/전체정지, 한 글자 타이핑+잉여문자 자동제거, 거짓 로그 수정, AutoHotkey 트리거 픽셀
//   - v7.1: 타이핑 15~35ms로 안정화(누락 방지) + 끝부분 잉여 검증을 내용 비교 방식으로 강화
//   - v7.2: 타이핑을 beforeinput/input 이벤트 시뮬레이션 방식으로 교체 (멘션 있어도 누락 없음)
//   - v8.0: 생성실패 자동 건너뛰기/연속실패 중지, 강제종료, 옛이미지 오다운로드 방지, 종료 안내창
//   - v8.1: ①기본 1장(x1) ②생성감지 세분화(완료/0장/차단) + 차단(이상활동·한도) 감지
//           ③항목당 자동 재시도 max_item_attempts=3(30~90초 대기) + 타임아웃 x1=6분
//           ④이미 저장된 파일 패스(chrome.downloads.search, 폴더경로 포함 매칭) — 없는 것만 생성
//   - v8.2: 봇감지 안전모드 — ①다중신호 감지(텍스트+캡차) ②차단시 정지+복구 오버레이(3버튼:
//           즉시재개/쿨다운자동재개/오늘중단) ③점증 쿨다운 프로브 30→120→360분(지터)·소진시 종료
//           ④복구 후 속도 절감(휴식 x2) ⑤예방: 시간당/하루 캡·N개마다 롱레스트·마라톤금지·행동노이즈
//           ⑥세션 2회 차단 시 그날 종료
//   - v8.2.1: 차단 오탐 제거(invisible reCAPTCHA 오인 → 보이는 챌린지/경고만)
//   - v8.2.2: 표시 이미지(JPEG) 대신 Flow 원본 다운로드(⋮→Download→Original size).
//             onDeterminingFilename으로 파일명 지정(원본 확장자 유지, jfif→jpg)
//   - v8.2.3: Download/Original size 메뉴 매칭 완화(포함) + 실패시 메뉴항목 로그
//   - v8.2.4: 다운로드 실패시 같은 타일 재시도(재생성X)+완료는 다운로드 성공시만(중복 방지)
//   - v8.3.0: 생성 원장(chrome.storage 영속) — 우리가 만든 걸 직접 기록해 중복 방지.
//             스킵 판단 = 다운로드 파일 OR 원장(dl). 원장 초기화 버튼.
// ============================================================
(function() {
  if (window.__FLOW_HELPER_LOADED__) {
    console.log('[FlowHelper] already loaded, skip');
    return;
  }
  window.__FLOW_HELPER_LOADED__ = true;
  console.log('[FlowHelper] content.js loaded (v8.0)');

  // ---------- 상태 ----------
  //   'idle' | 'running' | 'waiting_user' | 'downloading' | 'stopped' | 'force_stopped'
  let state = 'idle';
  let prompts = [];
  let settings = {};

  // ---------- 실행 추적 (v8.0) ----------
  let runStats = null;   // 자동화 1회 실행의 누적 통계
  function resetRunStats() {
    runStats = {
      completed: [],       // 정상 완료 항목 [{num, id, memo}]
      partial: [],         // 부분 완료 (예상보다 적게 받음) [{num, id, memo, got, expected}]
      skipped: [],         // 건너뛴 항목 (생성 실패) [{num, id, memo}]
      lastCompletedNum: 0, // 마지막으로 다운로드까지 끝난 번호
      lastCompletedItem: null,
      consecutiveFails: 0, // 연속 생성 실패 횟수 (성공 시 리셋)
      knownSrcsAtStart: new Set(), // 시작 시점에 이미 화면에 있던 이미지 src (옛 이미지)
      stopReason: null     // 'completed' | 'daily_limit' | 'user_stop' | 'force_stop' | 'user_timeout'
    };
  }

  // ---------- 유틸 ----------
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const rand  = (min, max) => min + Math.random() * (max - min);
  const wait  = (min, max) => sleep(rand(min, max));

  function log(text) {
    console.log('[FlowHelper]', text);
    try {
      chrome.runtime.sendMessage({ type: 'log', text, stage: settings.stage || 1 });
    } catch(e) {}
  }
  function progress(current, total) {
    try {
      chrome.runtime.sendMessage({
        type: 'progress', current, total, stage: settings.stage || 1
      });
    } catch(e) {}
  }
  function done() {
    try {
      chrome.runtime.sendMessage({ type: 'done', stage: settings.stage || 1 });
    } catch(e) {}
  }
  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.disabled;
  }

  // ---------- page_bridge 호출 ----------
  let bridgeCallId = 0;
  function callBridge(cmd, args = {}, timeoutMs = 3000) {
    return new Promise((resolve) => {
      const id = ++bridgeCallId;
      const handler = (e) => {
        if (!e.detail || e.detail.id !== id) return;
        document.removeEventListener('__fh_result', handler);
        resolve(e.detail.result);
      };
      document.addEventListener('__fh_result', handler);
      document.dispatchEvent(new CustomEvent('__fh_cmd', { detail: { id, cmd, args } }));
      setTimeout(() => {
        document.removeEventListener('__fh_result', handler);
        resolve({ ok: false, error: 'bridge timeout' });
      }, timeoutMs);
    });
  }

  // ---------- DOM 헬퍼 ----------
  function getEditor() {
    return document.querySelector('div[data-slate-editor="true"]');
  }

  function getAddButton() {
    const btns = document.querySelectorAll('button[aria-haspopup="dialog"]');
    for (const b of btns) {
      const icon = b.querySelector('i');
      if (icon && icon.textContent.trim().includes('add') && isVisible(b)) return b;
    }
    return null;
  }

  function findAssetSearchInput() {
    const inputs = document.querySelectorAll('input');
    for (const inp of inputs) {
      const ph = inp.placeholder || '';
      if (!isVisible(inp)) continue;
      if (ph.includes('애셋') || ph.includes('검색') || ph.toLowerCase().includes('search')) {
        return inp;
      }
    }
    return null;
  }

  // ---------- 에디터 조작 ----------
  async function clearEditor() {
    const editor = getEditor();
    if (editor) editor.focus();
    const r = await callBridge('clear');
    if (!r.ok) log('⚠️ 에디터 클리어 실패: ' + r.error);
    return r.ok;
  }

  // 텍스트를 한 글자씩 타이핑하듯 입력 (이벤트 시뮬레이션 방식)
  //   - Slate API 직접 호출 대신 keydown/beforeinput/input/keyup 이벤트를 발생시켜
  //     Slate가 스스로 커서(selection)를 관리하게 함 → 멘션이 있어도 누락 없음
  //   - 텍스트 입력 이벤트는 Flow가 막지 않음 (isTrusted 무관)
  //   - 속도: 10~25ms/자 (400자 ≈ 7초)
  async function insertText(text, opts = {}) {
    const editor = getEditor();
    if (!editor) { log('⚠️ 에디터 없음'); return false; }
    editor.focus();
    editor.click();
    await wait(150, 300);

    const minDelay = opts.minDelay || 10;
    const maxDelay = opts.maxDelay || 25;

    if (!text) return true;

    // 1) 한 글자씩 이벤트로 입력
    for (let i = 0; i < text.length; i++) {
      if (state === 'stopped') {
        // 중지 요청 시: 남은 글자를 빠르게 마저 입력하고 종료
        for (let j = i; j < text.length; j++) {
          typeOneChar(editor, text[j]);
        }
        return true;
      }
      typeOneChar(editor, text[i]);
      await sleep(minDelay + Math.random() * (maxDelay - minDelay));
    }

    await wait(200, 400);

    // 2) 입력 후 검증: 끝부분 잉여 문자 확인 후 제거 (안전장치)
    const r = await callBridge('getText');
    if (r.ok && typeof r.text === 'string') {
      const actual = r.text;
      const tailLen = Math.min(30, text.length);
      const anchor = text.slice(text.length - tailLen);
      const anchorPos = actual.lastIndexOf(anchor);
      if (anchorPos >= 0) {
        const anchorEnd = anchorPos + anchor.length;
        const excess = actual.length - anchorEnd;
        if (excess > 0) {
          log(`🧹 끝부분 잉여 문자 ${excess}자 감지 → 제거`);
          const del = await callBridge('deleteTail', { count: excess });
          if (del.ok && del.deleted > 0) {
            log(`🧹 ${del.deleted}자 제거 완료`);
          } else if (!del.ok) {
            log(`⚠️ 잉여 제거 실패: ${del.error}`);
          }
        }
      } else {
        log(`⚠️ 입력 검증: 끝부분 불일치 (누락 의심) — 수동 확인 권장`);
      }
    }

    return true;
  }

  // 한 글자를 키 입력 이벤트 시퀀스로 입력
  //   keydown → beforeinput(insertText) → input(insertText) → keyup
  //   Slate가 이 이벤트들을 받아 스스로 현재 커서 위치에 글자를 삽입함
  function typeOneChar(editor, char) {
    const code = /^[a-zA-Z]$/.test(char) ? `Key${char.toUpperCase()}` : '';
    const cc = char.charCodeAt(0);
    editor.dispatchEvent(new KeyboardEvent('keydown', {
      key: char, code, keyCode: cc, which: cc,
      bubbles: true, cancelable: true
    }));
    editor.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'insertText', data: char,
      bubbles: true, cancelable: true, composed: true
    }));
    editor.dispatchEvent(new InputEvent('input', {
      inputType: 'insertText', data: char,
      bubbles: true, composed: true
    }));
    editor.dispatchEvent(new KeyboardEvent('keyup', {
      key: char, code, keyCode: cc, which: cc,
      bubbles: true
    }));
  }

  async function getEditorText() {
    const r = await callBridge('getText');
    return r.ok ? r.text : '';
  }

  // ---------- 에셋 팝업 ----------
  async function waitForAssetPopup(timeoutMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (findAssetSearchInput()) return true;
      const dialog = document.querySelector('[role="dialog"]');
      if (dialog && dialog.querySelector('img')) return true;
      await sleep(200);
    }
    return false;
  }

  async function waitForPopupClose(timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!findAssetSearchInput()) {
        const dlg = document.querySelector('[role="dialog"]');
        if (!dlg || dlg.getBoundingClientRect().width === 0) return true;
      }
      await sleep(200);
    }
    return false;
  }

  // 파일명에서 확장자 제거 ("홍만득.jpeg" → "홍만득")
  function stripExt(s) {
    return (s || '').replace(/\.(jpe?g|png|webp|gif|bmp|mp4|mov|webm|avif)$/i, '').trim();
  }

  // "프롬프트에 추가" 버튼 찾기 (검증된 방식)
  function findAddToPromptButton() {
    const btns = [...document.querySelectorAll('button')];
    return btns.find(b => {
      if (!isVisible(b)) return false;
      const label = (b.getAttribute('aria-label') || '').toLowerCase();
      const text  = (b.textContent || '').toLowerCase();
      return label.includes('프롬프트에 추가') || text.includes('프롬프트에 추가')
          || label.includes('add to prompt') || text.includes('add to prompt');
    }) || null;
  }

  async function clickAddToPrompt(timeoutMs = 4000) {
    // 시작 전 잠깐 대기: 이전 호출의 옛 버튼이 사라질 시간을 줌
    await sleep(300);

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const btn = findAddToPromptButton();
      if (btn) {
        btn.click();
        // 클릭 후 잠깐 대기 → 팝업 닫힘 검증
        await sleep(500);
        const dialog = document.querySelector('[role="dialog"]');
        const stillOpen = dialog && dialog.getBoundingClientRect().width > 0;
        if (stillOpen) {
          // 팝업이 안 닫혔으면 한 번 더 시도 (가끔 첫 클릭이 무효 처리됨)
          await sleep(300);
          const btn2 = findAddToPromptButton();
          if (btn2) {
            btn2.click();
            await sleep(500);
            const dialog2 = document.querySelector('[role="dialog"]');
            if (dialog2 && dialog2.getBoundingClientRect().width > 0) {
              log('⚠️ "프롬프트에 추가" 클릭 후 팝업이 닫히지 않음');
              return false;
            }
          }
        }
        log('➕ "프롬프트에 추가" 추가 완료');
        return true;
      }
      await sleep(200);
    }
    // 진짜로 버튼을 못 찾은 경우만 경고
    log('⚠️ "프롬프트에 추가" 버튼 못 찾음 (시간 초과)');
    return false;
  }

  // 검색창에 한 글자씩 입력
  async function typeInSearchInput(input, text) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(150, 300);
    for (const ch of text) {
      setter.call(input, input.value + ch);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(20 + Math.random() * 40);
    }
  }

  // 현재 검색 결과 후보 수집 (role=option → 폴백 div)
  function collectAssetCandidates() {
    const dialog = document.querySelector('[role="dialog"]');
    const scope = dialog || document;
    const candidates = [];

    // 1차: role="option" 기반 (Flow 현재 구조)
    const options = [...scope.querySelectorAll('[role="option"]')];
    options.forEach(opt => {
      if (!isVisible(opt)) return;
      const img = opt.querySelector('img');
      let label = (img && img.getAttribute('alt')) || opt.textContent.trim();
      label = label.replace(/\s+/g, ' ').trim();
      if (!label) return;
      candidates.push({ el: opt, label, labelNoExt: stripExt(label) });
    });

    // 2차 폴백: cursor:pointer + img
    if (candidates.length === 0) {
      scope.querySelectorAll('div').forEach(div => {
        if (getComputedStyle(div).cursor !== 'pointer') return;
        if (!div.querySelector('img')) return;
        const r = div.getBoundingClientRect();
        if (r.width < 50 || r.height < 50 || r.width > 400) return;

        const img = div.querySelector('img');
        let label = (img && img.getAttribute('alt')) || '';
        if (!label) {
          div.querySelectorAll('div').forEach(c => {
            if (c.children.length === 0 && c.textContent.trim()) {
              if (!label) label = c.textContent.trim();
            }
          });
        }
        if (!label) label = div.textContent.replace(/\s+/g, ' ').trim().substring(0, 60);
        candidates.push({ el: div, label, labelNoExt: stripExt(label) });
      });
    }
    return candidates;
  }

  // 후보 중에서 name과 매칭되는 항목 찾기 (NFC 정규화 비교)
  //   반환: { el, label } 또는 null
  function matchCandidate(candidates, name) {
    if (candidates.length === 0) return null;
    const nameNFC = name.normalize('NFC');

    // 1순위: 확장자 뗀 이름이 정확히 일치 (양쪽 NFC 정규화)
    const exact = candidates.find(c => c.labelNoExt.normalize('NFC') === nameNFC);
    if (exact) return { ...exact, matchType: 'exact' };

    // 2순위: 검색 결과가 딱 1개
    if (candidates.length === 1) return { ...candidates[0], matchType: 'single' };

    // 3순위: 부분 일치 (NFC 정규화)
    const partial = candidates.find(c => {
      const lblNFC = c.labelNoExt.normalize('NFC');
      return lblNFC.includes(nameNFC) || nameNFC.includes(lblNFC);
    });
    if (partial) return { ...partial, matchType: 'partial' };

    return null;
  }

  // 한 가지 형식(NFC 또는 NFD)으로 검색 + 매칭 시도
  //   성공 시 매칭된 후보 정보 반환, 실패 시 null
  async function trySearchWithForm(input, name, form) {
    const query = name.normalize(form);
    await typeInSearchInput(input, query);
    log(`🔎 "${name}" 검색 중... (${form})`);
    await wait(1200, 2000);

    // 결과 렌더링 대기하며 몇 번 재확인
    for (let retry = 0; retry < 6; retry++) {
      const candidates = collectAssetCandidates();
      const matched = matchCandidate(candidates, name);
      if (matched) return matched;
      if (candidates.length > 0) {
        // 후보는 떴는데 매칭 안 됨 → 이 형식으로는 실패로 간주하고 빠르게 빠짐
        log(`   후보 ${candidates.length}개 (${form}) 매칭 없음: [${candidates.map(c => c.labelNoExt).join(', ').substring(0, 60)}]`);
        return null;
      }
      await sleep(400);
    }
    return null;  // 후보 자체가 안 뜸
  }

  async function searchAndSelectAsset(name) {
    const input = findAssetSearchInput();
    if (!input) { log(`⚠️ "${name}" 검색창 없음`); return false; }

    input.focus();

    // 1) NFC로 먼저 시도 (Windows·웹 표준)
    let matched = await trySearchWithForm(input, name, 'NFC');

    // 2) 실패하면 NFD로 재시도 (macOS 파일시스템에서 업로드된 에셋)
    if (!matched) {
      log(`   NFC 실패 → NFD로 재시도`);
      matched = await trySearchWithForm(input, name, 'NFD');
    }

    if (matched) {
      const typeLabel = matched.matchType === 'exact' ? '정확 일치'
                      : matched.matchType === 'single' ? '단일 결과 선택'
                      : '부분 일치(정확 일치 없음)';
      const icon = matched.matchType === 'partial' ? '⚠️' : '🎯';
      log(`${icon} ${typeLabel}: "${matched.label}"`);
      matched.el.click();
      await wait(500, 800);
      return await clickAddToPrompt();
    }

    log(`❌ "${name}" 매칭 실패 (NFC/NFD 모두 시도함)`);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return false;
  }

  // ---------- 프롬프트 파싱 ----------
  function extractAssetNames(text) {
    const names = [];
    const regex = /@\[([^\]]+)\]/g;
    let m;
    while ((m = regex.exec(text)) !== null) names.push(m[1]);
    return names;
  }

  // ---------- 프롬프트 입력 ----------
  async function inputPrompt(promptText, stage) {
    log(`✏️ 입력: "${promptText.substring(0, 60)}${promptText.length > 60 ? '...' : ''}"`);

    await clearEditor();
    await wait(300, 500);

    if (stage === 2) {
      const assetNames = extractAssetNames(promptText);
      for (const name of assetNames) {
        if (state === 'stopped') return false;
        await wait(500, 900);

        const addBtn = getAddButton();
        if (!addBtn) {
          log(`⚠️ + 버튼 못 찾음, "${name}" 건너뜀`);
          continue;
        }
        addBtn.click();
        log(`🔗 "${name}" 에셋 팝업 열기`);
        await wait(800, 1300);

        const opened = await waitForAssetPopup();
        if (!opened) {
          log(`⚠️ "${name}" 팝업 안 열림`);
          continue;
        }

        await wait(300, 600);
        await searchAndSelectAsset(name);
        await waitForPopupClose();
        await wait(500, 900);
      }
    }

    const cleanText = stage === 2
      ? promptText.replace(/@\[([^\]]+)\]/g, '$1').replace(/\s{2,}/g, ' ').trim()
      : promptText;

    const editor = getEditor();
    if (editor) { editor.focus(); editor.click(); }
    await wait(200, 400);

    const inserted = await insertText(cleanText);
    if (!inserted) return false;

    await wait(300, 500);
    return true;
  }

  // ---------- 사용자 Generate 클릭 대기 오버레이 ----------
  function showWaitOverlay(currentNum, total, item) {
    removeWaitOverlay();
    const overlay = document.createElement('div');
    overlay.id = '__fh_overlay';
    overlay.style.cssText = `
      position: fixed; top: 24px; right: 24px; z-index: 2147483647;
      background: #08091f;
      border: 1px solid #1e2448;
      color: #e8eaf0; padding: 18px 22px; border-radius: 12px;
      box-shadow: 0 12px 36px rgba(0,0,0,0.6);
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans KR", sans-serif;
      font-size: 13px; max-width: 340px; line-height: 1.5;
    `;
    overlay.innerHTML = `
      <style>
        @keyframes __fh_blink {
          0%, 100% { opacity: 1; }
          50%      { opacity: 0.35; }
        }
        #__fh_overlay .__fh_blink {
          color: #ec2123;
          font-weight: 900;
          animation: __fh_blink 1s ease-in-out infinite;
        }
      </style>
      <div style="font-size:15px; margin-bottom:8px;">
        <span class="__fh_blink">▶ Generate 또는 Enter</span><br>
        <span style="font-size:12px; color:#7880a0; font-weight:500;">를 눌러 대기 중...</span>
      </div>
      <div style="padding-top:8px; border-top:1px solid #1e2448; font-size:12px;">
        <span style="color:#7880a0;">${currentNum}/${total}</span>
        <span style="color:#e8eaf0; font-weight:600;"> · ${item.id || ''} ${item.memo || ''}</span><br>
        <span style="color:#7880a0; font-size:11px;">"${(item.prompt || '').substring(0, 50)}${item.prompt && item.prompt.length > 50 ? '...' : ''}"</span>
      </div>
    `;
    document.body.appendChild(overlay);

    // ── AutoHotkey용 트리거 픽셀 (20×20 마젠타) ──
    // 알림 박스 우측 하단에 배치. 알림이 떴을 때만 보이므로
    // AutoHotkey가 이 색을 감지하면 "Generate 누를 차례"라는 신호.
    // (overlay 자체는 깜빡임이 있어서, 트리거 픽셀은 별도 div로 두어 색상 고정)
    const pixel = document.createElement('div');
    pixel.id = '__fh_trigger_pixel';
    // 알림 박스의 우측 하단 안쪽 (top: 24px + 박스 높이, right: 24px + 8px 안쪽)
    // 알림 박스 높이가 가변이라 박스 우측 하단을 따로 계산하기 어려움
    // → 알림 박스 바로 아래 우측에 별도 표시 (사이드패널 화면 우측 상단 영역, 위치 안정적)
    pixel.style.cssText = `
      position: fixed;
      top: 4px;
      right: 4px;
      width: 20px;
      height: 20px;
      background: #FF00FF;
      z-index: 2147483647;
      pointer-events: none;
    `;
    document.body.appendChild(pixel);
  }

  function removeWaitOverlay() {
    const old = document.getElementById('__fh_overlay');
    if (old) old.remove();
    const pix = document.getElementById('__fh_trigger_pixel');
    if (pix) pix.remove();
  }

  // ---------- 종료 안내창 (v8.0) ----------
  function removeEndOverlay() {
    const old = document.getElementById('__fh_end_overlay');
    if (old) old.remove();
  }

  function showEndOverlay(totalOriginal) {
    removeEndOverlay();
    if (!runStats) return;

    const reason = runStats.stopReason;
    // 정상 완료 vs 비정상 중단에 따라 헤더/색상 다르게
    let headerIcon, headerText, headerColor, reasonText;
    if (reason === 'completed') {
      headerIcon = '✅';
      headerText = '자동화 완료';
      headerColor = '#00d48a';
      reasonText = '';
    } else if (reason === 'daily_limit') {
      headerIcon = '⛔';
      headerText = '자동화 중단';
      headerColor = '#ec2123';
      reasonText = '이유: 연속 생성 실패 (일일 한도 추정)';
    } else if (reason === 'user_timeout') {
      headerIcon = '⏱️';
      headerText = '자동화 중단';
      headerColor = '#f0b429';
      reasonText = '이유: 사용자 클릭 대기 시간 초과 (20분)';
    } else if (reason === 'force_stop') {
      headerIcon = '⛔';
      headerText = '강제 종료됨';
      headerColor = '#ec2123';
      reasonText = '이유: 사용자 강제 종료';
    } else { // user_stop
      headerIcon = '⏹️';
      headerText = '중지됨';
      headerColor = '#f0b429';
      reasonText = '이유: 사용자 중지';
    }

    // 다음 시작 안내 (마지막 완료 다음 번호)
    let nextGuide = '';
    if (reason === 'daily_limit' || reason === 'user_timeout' || reason === 'force_stop' || reason === 'user_stop') {
      if (runStats.lastCompletedNum > 0) {
        const nextNum = runStats.lastCompletedNum + 1;
        nextGuide = `
          <div style="margin-top:10px; padding:10px 12px; background:#0c1530; border-radius:8px; border-left:3px solid ${headerColor};">
            <div style="color:#00d48a; font-weight:700; font-size:13px;">✅ ${runStats.lastCompletedNum}번까지 완료</div>
            <div style="color:#e8eaf0; font-size:12px; margin-top:4px;">▶ 이어서 하려면 <b>${nextNum}번</b>부터 시작하세요</div>
          </div>`;
      } else {
        nextGuide = `
          <div style="margin-top:10px; padding:10px 12px; background:#0c1530; border-radius:8px;">
            <div style="color:#7880a0; font-size:12px;">완료된 항목이 없습니다. 처음부터 다시 시도하세요.</div>
          </div>`;
      }
    }

    // 건너뛴 항목 목록 (0장 = 다시 만들어야 함)
    let skippedHtml = '';
    if (runStats.skipped.length > 0) {
      const items = runStats.skipped.map(s =>
        `<div style="color:#e8eaf0; font-size:11px; padding:1px 0;">· ${s.id} ${s.memo}</div>`
      ).join('');
      skippedHtml = `
        <div style="margin-top:10px;">
          <div style="color:#ec2123; font-weight:700; font-size:12px;">⏭️ 건너뜀 (생성 실패) — 다시 만드세요</div>
          <div style="margin-top:4px; max-height:90px; overflow-y:auto;">${items}</div>
        </div>`;
    }

    // 부분 완료 항목 (사용자 선택)
    let partialHtml = '';
    if (runStats.partial.length > 0) {
      const items = runStats.partial.map(p =>
        `<div style="color:#e8eaf0; font-size:11px; padding:1px 0;">· ${p.id} ${p.memo} (${p.got}/${p.expected}장)</div>`
      ).join('');
      partialHtml = `
        <div style="margin-top:10px;">
          <div style="color:#f0b429; font-weight:700; font-size:12px;">⚠️ 부분 완료 — 필요시 다시</div>
          <div style="margin-top:4px; max-height:70px; overflow-y:auto;">${items}</div>
        </div>`;
    }

    const overlay = document.createElement('div');
    overlay.id = '__fh_end_overlay';
    overlay.style.cssText = `
      position: fixed; top: 24px; right: 24px; z-index: 2147483647;
      background: #08091f; border: 1px solid #1e2448;
      color: #e8eaf0; padding: 18px 20px; border-radius: 12px;
      box-shadow: 0 12px 40px rgba(0,0,0,0.7);
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans KR", sans-serif;
      font-size: 13px; width: 340px; line-height: 1.5;
    `;
    overlay.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span style="font-size:16px; font-weight:800; color:${headerColor};">${headerIcon} ${headerText}</span>
        <span id="__fh_end_close" style="cursor:pointer; color:#7880a0; font-size:18px; padding:0 4px;">×</span>
      </div>
      ${reasonText ? `<div style="color:#7880a0; font-size:12px; margin-top:6px;">${reasonText}</div>` : ''}
      <div style="margin-top:10px; padding-top:10px; border-top:1px solid #1e2448; font-size:12px; color:#e8eaf0;">
        총 ${totalOriginal}개 · 완료 <b style="color:#00d48a;">${runStats.completed.length}</b> · 부분 <b style="color:#f0b429;">${runStats.partial.length}</b> · 건너뜀 <b style="color:#ec2123;">${runStats.skipped.length}</b>
      </div>
      ${nextGuide}
      ${skippedHtml}
      ${partialHtml}
      <div style="margin-top:14px; text-align:right;">
        <button id="__fh_end_ok" style="background:${headerColor}; color:#fff; border:none; padding:7px 20px; border-radius:7px; font-size:13px; font-weight:700; cursor:pointer;">확인</button>
      </div>
    `;
    document.body.appendChild(overlay);

    const close = () => removeEndOverlay();
    document.getElementById('__fh_end_close').addEventListener('click', close);
    document.getElementById('__fh_end_ok').addEventListener('click', close);
  }

  async function waitForUserGenerate(initialTileIds, timeoutMs = 20 * 60 * 1000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (state === 'stopped' || state === 'force_stopped') return null;
      const currentIds = getCurrentTileIds();
      const newIds = [...currentIds].filter(id => !initialTileIds.has(id));
      if (newIds.length > 0) return newIds;
      await sleep(500);
    }
    return null;
  }

  // ---------- 타일 추적 ----------
  function getCurrentTileIds() {
    const ids = new Set();
    document.querySelectorAll('div[data-tile-id]').forEach(d => {
      ids.add(d.dataset.tileId);
    });
    return ids;
  }

  // 현재 화면에 있는 모든 이미지 src 수집 (옛 이미지 식별용)
  function collectAllImageSrcs() {
    const srcs = new Set();
    document.querySelectorAll('img').forEach(img => {
      if (img.src && img.src.includes('labs.google')) {
        srcs.add(img.src);
      }
    });
    return srcs;
  }

  function getTileInfo(tileId) {
    const divs = document.querySelectorAll(`div[data-tile-id="${tileId}"]`);
    for (const div of divs) {
      const img = div.querySelector('img');
      const hasImg = img && img.src && img.src.includes('labs.google');
      return { hasImg, imgSrc: hasImg ? img.src : null };
    }
    return null;
  }

  // 생성 완료 대기 (v8.0)
  //   - 최대 10분 대기
  //   - 새 이미지가 하나라도 완성되면 즉시 반환 안 하고, 모두 완성되거나 타임아웃까지 대기
  //   - 단, 시작 시점에 이미 있던 옛 이미지 src는 제외 (오다운로드 방지)
  //   - 반환: { results: {tid:src}, timedOut: bool }
  async function waitForTilesComplete(tileIds, expectedCount, timeoutMs = 10 * 60 * 1000) {
    const start = Date.now();
    const results = {};
    let lastLog = 0;
    const knownOld = runStats ? runStats.knownSrcsAtStart : new Set();

    while (Date.now() - start < timeoutMs) {
      // 강제 종료 요청 시 즉시 빠짐
      if (state === 'force_stopped') {
        return { results, timedOut: false, forced: true };
      }
      // 차단(한도/이상활동) 감지 시 즉시 빠짐
      if (detectBlocked()) {
        return { results, timedOut: false, blocked: true };
      }

      let allDone = true;
      for (const tid of tileIds) {
        if (results[tid]) continue;
        const info = getTileInfo(tid);
        if (info && info.hasImg && !knownOld.has(info.imgSrc)) {
          // 새로 생성된 이미지만 (옛 이미지 src 제외)
          results[tid] = info.imgSrc;
          log(`🖼️ 완성 (${Object.keys(results).length}/${tileIds.length})`);
        } else {
          allDone = false;
        }
      }
      if (allDone) return { results, timedOut: false };

      if (Date.now() - lastLog > 30000) {
        lastLog = Date.now();
        const mins = Math.floor((Date.now() - start) / 60000);
        log(`⏳ 생성 대기 중... (${Object.keys(results).length}/${tileIds.length}) [${mins}분 경과]`);
      }
      await sleep(1500);
    }

    // 10분 타임아웃
    return { results, timedOut: true };
  }

  // ---------- 파일명 ----------
  function sanitize(s) {
    return (s || '')
      .replace(/[\\/:*?"<>|]/g, '_')   // OS 금지 문자만 _로 치환
      .replace(/[\r\n\t]+/g, ' ')      // 줄바꿈/탭은 공백으로 (공백 자체는 유지)
      .replace(/ {2,}/g, ' ')          // 연속 공백은 1칸으로
      .trim()
      .substring(0, 80);
  }

  function buildFilename(item, subIndex, total) {
    const folder = sanitize(settings.folderName || 'flow_output');
    const memo = sanitize(item.memo) || sanitize(item.id) || `image_${Date.now()}`;
    const suffix = total > 1 ? `_${subIndex + 1}` : '';
    return `${folder}/${memo}${suffix}.png`;
  }
  // 확장자 없는 파일명 베이스 (원본 다운로드는 실제 확장자를 background가 붙임)
  function buildFilenameBase(item, subIndex, total) {
    const folder = sanitize(settings.folderName || 'flow_output');
    const memo = sanitize(item.memo) || sanitize(item.id) || `image_${Date.now()}`;
    const suffix = total > 1 ? `_${subIndex + 1}` : '';
    return `${folder}/${memo}${suffix}`;
  }

  // ====== 원본 다운로드 (Flow ⋮More → Download → Original size) ======
  function tileEls(tileId) { return [...document.querySelectorAll(`div[data-tile-id="${tileId}"]`)]; }

  async function clickMoreFor(tileId) {
    const tiles = tileEls(tileId);
    for (const tile of tiles) {
      const img = tile.querySelector('img');
      if (img) { // 컨트롤 노출용 hover
        img.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        tile.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        tile.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
        await sleep(400);
      }
      const more = [...tile.querySelectorAll('button[aria-haspopup="menu"]')].find(b => {
        const ic = b.querySelector('i'); return ic && ic.textContent.trim().includes('more_vert') && isVisible(b);
      });
      if (more) { more.click(); return true; }
    }
    // 폴백: 화면의 보이는 more_vert 아무거나
    const more = [...document.querySelectorAll('button[aria-haspopup="menu"]')].find(b => {
      const ic = b.querySelector('i'); return ic && ic.textContent.includes('more_vert') && isVisible(b);
    });
    if (more) { more.click(); return true; }
    return false;
  }

  async function clickMenuItem(re, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const it = [...document.querySelectorAll('[role="menuitem"]')]
        .find(m => isVisible(m) && re.test((m.innerText || m.textContent || '')));
      if (it) { it.click(); return true; }
      await sleep(200);
    }
    return false;
  }

  // 현재 보이는 메뉴 항목 라벨 덤프 (진단용)
  function dumpMenuItems() {
    const items = [...document.querySelectorAll('[role="menuitem"],[role="option"]')]
      .filter(isVisible)
      .map(m => (m.innerText || m.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30))
      .filter(Boolean);
    return items.length ? items.join(' | ') : '(보이는 메뉴항목 없음)';
  }

  // 화면의 보이는 버튼/메뉴 구조 진단 덤프 (셀렉터 파악용)
  function dumpDownloadDebug() {
    const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const btns = [...document.querySelectorAll('button')].filter(vis).map(b => {
      const al = (b.getAttribute('aria-label') || '').trim().slice(0, 22);
      const ic = (b.querySelector('i')?.textContent || '').trim().slice(0, 16);
      const hp = b.getAttribute('aria-haspopup') || '';
      return (al || ic || '·') + (hp ? `{${hp}}` : '');
    });
    const uniq = [...new Set(btns)].slice(0, 45);
    const menus = document.querySelectorAll('[role="menu"]').length;
    const mitems = document.querySelectorAll('[role="menuitem"]').length;
    const links = [...document.querySelectorAll('a[download],a[href*="download"]')].length;
    return `menu=${menus} menuitem=${mitems} a[download]=${links} | 버튼들: ${uniq.join(' , ')}`;
  }

  // 한 타일을 원본 다운로드로 저장 → 성공 true
  async function downloadViaMenu(tileId, base) {
    try { await chrome.runtime.sendMessage({ type: 'setExpectedDownload', base }); } catch (e) {}
    log('🔧 다운로드 전 화면 진단: ' + dumpDownloadDebug());   // ← 실제 버튼 구조 파악용
    if (!(await clickMoreFor(tileId))) { log('⚠️ ⋮(More) 버튼 못 찾음 — ' + dumpDownloadDebug()); return false; }
    await sleep(800);
    log('🔧 ⋮ 클릭 후: ' + dumpDownloadDebug());
    // 'Download'(포함 매칭) — 아이콘텍스트가 붙어있어도 잡히게
    if (!(await clickMenuItem(/download|다운로드|내려받기|저장/i))) {
      log('⚠️ Download 메뉴 없음 — 현재 항목: ' + dumpMenuItems());
      try { document.body.click(); } catch (e) {}
      return false;
    }
    await sleep(800);
    // 크기 옵션(1K Original size / 원본 등)
    if (!(await clickMenuItem(/original size|원본|original|\d+k/i))) {
      log('⚠️ Original size 옵션 없음 — 현재 항목: ' + dumpMenuItems());
      try { document.body.click(); } catch (e) {}
      return false;
    }
    await sleep(1800);  // 다운로드 트리거 대기
    log(`📥 원본 저장 요청: ${base}.*`);
    return true;
  }

  // ---------- 다운로드 ----------
  async function downloadResults(imgUrls, item) {
    const total = imgUrls.length;
    for (let i = 0; i < imgUrls.length; i++) {
      // 중지 요청이 와도 이미 받은 이미지는 끝까지 다운로드
      const url = imgUrls[i];
      const filename = buildFilename(item, i, total);
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'download', url, filename
        });
        if (resp && resp.ok) {
          log(`📥 저장: ${filename}`);
        } else {
          log(`⚠️ 저장 실패: ${filename} (${resp && resp.error})`);
        }
      } catch (e) {
        log(`⚠️ 다운로드 메시지 실패: ${e.message}`);
      }
      await wait(200, 500);
    }
  }

  // ====== 안전(봇 회피) 설정 — 코드 상단 상수 ======
  const SAFETY = {
    cooldownsMin: [30, 120, 360],   // 점증 쿨다운: 30분 → 2시간 → 6시간
    cooldownJitter: 0.15,           // ±15% 지터(규칙성 제거)
    hourlyCap: 10,                  // 시간당 생성 캡
    dailyCap: 50,                   // 하루 총 캡(날짜별, storage 영속)
    longRestEvery: 5,               // N개마다 롱레스트
    longRestMin: [10, 20],          // 롱레스트 분 범위
    maxSessionMin: 75,              // 연속 N분 후 강제 휴식(마라톤 금지)
    blockEpisodesStop: 2,           // 세션 내 차단 N회 → 오늘 종료
    slowdownMax: 4                  // 복구 후 속도 절감 배율 상한
  };
  let safety = null;
  function resetSafety() {
    safety = { sessionStart: Date.now(), genTimes: [], itemsSinceRest: 0,
               slowdown: 1, cooldownTier: 0, episodes: 0, inEpisode: false };
  }

  // ====== 차단 신호 감지 (오탐 방지: '실제로 보이는' 경고/챌린지만) ======
  //   - 페이지 전체 텍스트가 아니라 '보이는 경고/대화상자'에서만 강한 문구를 찾는다
  //   - 항상 깔려있는 invisible reCAPTCHA는 무시하고, 실제 풀어야 하는 챌린지(bframe)만 캡차로 인정
  //   - 진짜 차단의 1차 신호는 '연속 0장 생성'(행동 기반)이며, 이건 메인 루프에서 처리
  const STRONG_BLOCK = ['unusual activity', 'suspicious activity', 'automated', '자동화된', '비정상적인 활동', '이상 활동이 감지', '비정상적인 트래픽'];
  function detectBlockSignals() {
    let textFlag = false;
    const banners = document.querySelectorAll('[role="alert"],[role="alertdialog"],[aria-live="assertive"]');
    for (const b of banners) {
      if (!isVisible(b)) continue;
      const tx = (b.innerText || '').toLowerCase();
      if (STRONG_BLOCK.some(s => tx.includes(s.toLowerCase()))) { textFlag = true; break; }
    }
    // 실제 캡차 '챌린지'(풀어야 하는 팝업)만 — 안 보이는 invisible recaptcha는 제외
    let captcha = false;
    const ch = document.querySelector('iframe[src*="bframe"],iframe[title*="recaptcha challenge" i]');
    if (ch && isVisible(ch)) captcha = true;
    return { blocked: textFlag || captcha, textFlag, captcha };
  }
  function detectBlocked() { return detectBlockSignals().blocked; }

  // ====== 생성 원장 (chrome.storage 영속) — 우리가 만든 걸 직접 기록해 중복 방지 ======
  //   key = "폴더/이름", value = { gen:생성됨, dl:다운로드됨, ts }
  let ledger = {};
  function ledgerInit() { return new Promise(r => chrome.storage.local.get(['fh_ledger'], o => { ledger = o.fh_ledger || {}; r(); })); }
  function ledgerPersist() { try { chrome.storage.local.set({ fh_ledger: ledger }); } catch (e) {} }
  function ledgerKey(item) { return buildFilenameBase(item, 0, 1); }   // 폴더/이름
  function ledgerSet(key, patch) {
    ledger[key] = Object.assign({ gen: false, dl: false }, ledger[key], patch, { ts: Date.now() });
    ledgerPersist();
  }

  // ====== 이미 저장된 항목 확인 (원장 + 다운로드 기록 둘 다) ======
  async function alreadySaved(item) {
    const key = ledgerKey(item);
    if (ledger[key] && ledger[key].dl) return true;                 // 원장: 다운로드 완료 기록 (기록 지워져도 유지)
    const folder = sanitize(settings.folderName || 'flow_output');
    const memo = sanitize(item.memo) || sanitize(item.id);
    if (!memo) return false;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'checkExists', folder, memo });
      if (r && r.exists) { ledgerSet(key, { dl: true }); return true; }   // 디스크에 있으면 원장에도 기록
    } catch (e) {}
    return false;
  }

  // 중지 가능한 긴 대기
  async function interruptibleWait(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (state === 'stopped' || state === 'force_stopped') return;
      await sleep(500);
    }
  }

  // ====== 일일 카운터 (storage 영속, 날짜별) ======
  function dayKey() { const d = new Date(); return `gen_${d.getFullYear()}_${d.getMonth()+1}_${d.getDate()}`; }
  function getDayCount() { return new Promise(r => chrome.storage.local.get([dayKey()], o => r(o[dayKey()] || 0))); }
  function bumpDayCount() { return new Promise(r => { const k = dayKey(); chrome.storage.local.get([k], o => { const c = (o[k]||0)+1; chrome.storage.local.set({ [k]: c }, () => r(c)); }); }); }

  // ====== 사람 같은 휴식 (넓은 분산 + 가끔 긴 멈춤) × slowdown ======
  function humanRestMs() {
    const r = Math.random();
    let base;
    if (r < 0.15) base = rand(2000, 6000);           // 가끔 짧게
    else if (r < 0.85) base = rand(45000, 120000);   // 보통 45~120초
    else base = rand(180000, 420000);                // 가끔 3~7분(딴짓)
    return Math.round(base * safety.slowdown);
  }

  // ====== 행동 노이즈 (마우스 이동 + 가끔 스크롤) ======
  async function behaviorNoise() {
    try {
      const n = 2 + Math.floor(Math.random() * 3);
      for (let i = 0; i < n; i++) {
        const x = Math.random() * window.innerWidth, y = Math.random() * window.innerHeight;
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
        await sleep(rand(120, 400));
      }
      if (Math.random() < 0.5) { window.scrollBy(0, rand(-300, 400)); await sleep(rand(300, 900)); }
    } catch (e) {}
  }

  // ====== 처리량/세션 게이트 (캡·롱레스트·세션한도) → 'ok'|'stop' ======
  async function safetyGate() {
    const now = Date.now();
    // 마라톤 금지: 연속 세션 시간 초과 시 강제 휴식
    if ((now - safety.sessionStart) > SAFETY.maxSessionMin * 60000) {
      const restMs = rand(SAFETY.longRestMin[0], SAFETY.longRestMin[1]) * 60000;
      log(`😴 연속 ${SAFETY.maxSessionMin}분 — 강제 휴식 ${Math.round(restMs/60000)}분 (계정 안전)`);
      await interruptibleWait(restMs);
      safety.sessionStart = Date.now();
      if (state === 'stopped' || state === 'force_stopped') return 'stop';
    }
    // 일일 캡
    if ((await getDayCount()) >= SAFETY.dailyCap) {
      log(`🧯 하루 생성 한도(${SAFETY.dailyCap}장) 도달 — 오늘은 종료(내일 다시 시작하면 빠진 것만)`);
      return 'stop';
    }
    // 시간당 캡 (slowdown이면 더 빡빡하게)
    safety.genTimes = safety.genTimes.filter(t => now - t < 3600000);
    const cap = Math.max(3, Math.round(SAFETY.hourlyCap / safety.slowdown));
    if (safety.genTimes.length >= cap) {
      const waitMs = 3600000 - (now - safety.genTimes[0]) + 5000;
      log(`🧯 시간당 한도(${cap}장) 도달 — ${Math.round(waitMs/60000)}분 쉼`);
      await interruptibleWait(waitMs);
      if (state === 'stopped' || state === 'force_stopped') return 'stop';
    }
    // N개마다 롱레스트
    if (safety.itemsSinceRest >= SAFETY.longRestEvery) {
      const restMs = rand(SAFETY.longRestMin[0], SAFETY.longRestMin[1]) * 60000;
      log(`☕ ${SAFETY.longRestEvery}개 완료 — 롱레스트 ${Math.round(restMs/60000)}분`);
      await interruptibleWait(restMs);
      safety.itemsSinceRest = 0;
      if (state === 'stopped' || state === 'force_stopped') return 'stop';
    }
    return 'ok';
  }

  // ====== 차단 복구 오버레이 (3버튼) ======
  function removeBlockedOverlay() { const o = document.getElementById('__fh_blocked'); if (o) o.remove(); }
  function showBlockedOverlay(reason) {
    removeBlockedOverlay();
    const ov = document.createElement('div');
    ov.id = '__fh_blocked';
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(5,7,28,.85);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Noto Sans KR",sans-serif;';
    ov.innerHTML = `
      <div style="background:#0a0c24;border:1px solid #ec2123;border-radius:14px;padding:24px 26px;max-width:430px;color:#e8eaf0;box-shadow:0 12px 48px rgba(0,0,0,.7);">
        <div style="font-size:18px;font-weight:800;color:#ec2123;">⚠️ Flow 이상활동 감지</div>
        <p style="font-size:13px;color:#c9cee0;line-height:1.6;margin:12px 0;">자동 생성을 멈췄습니다 <span style="color:#7880a0;">(${reason})</span>.<br>화면의 <b>경고/캡차를 직접 해결</b>(필요시 새로고침·재로그인)하고, 경고가 <b>사라졌는지 확인</b>한 뒤 선택하세요.</p>
        <p style="font-size:12px;color:#f0b429;margin-bottom:14px;">⚠ 반복 차단은 계정에 위험합니다. 확실치 않으면 충분히 쉬세요.</p>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <button id="__fh_resume" style="padding:10px;border:none;border-radius:8px;background:#00a86b;color:#fff;font-size:13px;font-weight:700;cursor:pointer;">▶ 지금 재개 (경고 해소 확인함 · 속도 절반)</button>
          <button id="__fh_cool" style="padding:10px;border:none;border-radius:8px;background:#caa42a;color:#1a1a1a;font-size:13px;font-weight:700;cursor:pointer;">⏳ 쿨다운 후 자동 재개 (자리 비울 때)</button>
          <button id="__fh_stopd" style="padding:10px;border:1px solid #ec2123;border-radius:8px;background:transparent;color:#ec2123;font-size:13px;font-weight:700;cursor:pointer;">■ 오늘 완전 중단</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
  }
  function awaitBlockChoice() {
    return new Promise(resolve => {
      const pick = (c) => { resolve(c); };
      const r = document.getElementById('__fh_resume');
      const cd = document.getElementById('__fh_cool');
      const sd = document.getElementById('__fh_stopd');
      if (r) r.onclick = () => pick('resume');
      if (cd) cd.onclick = () => pick('cooldown');
      if (sd) sd.onclick = () => pick('stop');
      // 강제종료/중지도 감시
      const iv = setInterval(() => {
        if (state === 'force_stopped' || state === 'stopped') { clearInterval(iv); pick('stop'); }
      }, 500);
    });
  }

  // ====== 차단 처리 → 'resume' | 'stop' ======
  async function handleBlock(reason) {
    removeWaitOverlay();
    state = 'paused_blocked';
    safety.inEpisode = true;
    log(`🛑 차단 감지(${reason}) — 자동 생성 정지. 더 이상 Generate를 누르지 않습니다`);

    showBlockedOverlay(reason);
    const choice = await awaitBlockChoice();
    removeBlockedOverlay();

    if (choice === 'stop') { runStats.stopReason = 'daily_limit'; return 'stop'; }

    if (choice === 'resume') {
      safety.slowdown = Math.min(safety.slowdown * 2, SAFETY.slowdownMax);
      log(`▶ 사용자 재개 — 안전 위해 속도 절감(휴식 x${safety.slowdown})`);
      state = 'running';
      return 'resume';
    }

    // cooldown: 점증 쿨다운 후 프로브
    if (safety.cooldownTier >= SAFETY.cooldownsMin.length) {
      log('🛑 쿨다운 단계 모두 소진 — 장시간 차단. 24시간 뒤 재시도 권장. 오늘 종료');
      runStats.stopReason = 'daily_limit';
      return 'stop';
    }
    const min = SAFETY.cooldownsMin[safety.cooldownTier++];
    const ms = Math.round(min * 60000 * (1 + (Math.random() * 2 - 1) * SAFETY.cooldownJitter));
    const at = new Date(Date.now() + ms);
    log(`⏳ 쿨다운 ${Math.round(ms/60000)}분 — ${at.toLocaleTimeString()} 프로브 예정 (단계 ${safety.cooldownTier}/${SAFETY.cooldownsMin.length})`);
    await interruptibleWait(ms);
    if (state === 'force_stopped' || state === 'stopped') { runStats.stopReason = runStats.stopReason || 'user_stop'; return 'stop'; }
    safety.slowdown = Math.min(safety.slowdown * 2, SAFETY.slowdownMax);
    log(`🔬 프로브 — 다음 1건으로 해제 확인 (속도 x${safety.slowdown})`);
    state = 'running';
    return 'resume';   // 다음 항목이 프로브; 또 차단되면 handleBlock 재호출 → 다음 단계
  }

  // ---------- 메인 루프 (v8.2) ----------
  async function runAutomation() {
    if (state === 'running' || state === 'waiting_user' || state === 'downloading' || state === 'paused_blocked') {
      log('⚠️ 이미 실행 중');
      return;
    }
    state = 'running';
    resetRunStats();
    resetSafety();
    await ledgerInit();   // 생성 원장 로드
    const stage = settings.stage || 1;
    const expectedImageCount = settings.expectedImageCount || 1;       // 기본 1장
    const totalOriginal = settings.totalOriginal || prompts.length;
    const startNum = settings.startNum || 1;
    const maxItemAttempts = settings.maxItemAttempts || 3;             // 항목당 자동 재시도(re-make)
    const genTimeoutMs = (settings.genTimeoutMin || 6) * 60 * 1000;    // x1 기본 6분

    runStats.knownSrcsAtStart = collectAllImageSrcs();

    log('━━━━━━━━━━━━━━━━━━━━');
    log(`▶ ${stage}단계 자동화 시작 (v8.2 · 안전모드)`);
    log(`   대상: ${prompts.length}개 (전체 ${totalOriginal}개 중 ${startNum}번부터)`);
    log(`   장당 ${expectedImageCount}장 · 항목당 ${maxItemAttempts}회 재시도 · 타임아웃 ${genTimeoutMs/60000}분`);
    log(`   안전: 시간당 ${SAFETY.hourlyCap}·하루 ${SAFETY.dailyCap} 캡, ${SAFETY.longRestEvery}개마다 휴식, 쿨다운 ${SAFETY.cooldownsMin.join('/')}분`);
    log(`📁 저장 폴더: Downloads/${settings.folderName}/`);

    // 0) 이미 저장된 항목 사전 분류 (없는 것만 생성)
    log('🔎 기존 저장본 확인 중...');
    const plan = [];
    let skipCount = 0;
    for (const item of prompts) {
      const exists = await alreadySaved(item);
      plan.push({ item, skip: exists });
      if (exists) skipCount++;
    }
    log(`📂 이미 있음 ${skipCount}개 건너뜀 · ${plan.length - skipCount}건 생성 시작`);
    log('━━━━━━━━━━━━━━━━━━━━');

    for (let i = 0; i < plan.length; i++) {
      if (state === 'stopped' || state === 'force_stopped') break;
      const { item, skip } = plan[i];
      const displayNum = (item.originalIndex !== undefined ? item.originalIndex : i) + 1;

      // 이미 있음 → 즉시 건너뜀 (무거운 DOM 제어 생략)
      if (skip) {
        log(`⏭️ [${displayNum}/${totalOriginal}] 이미 있음 — 건너뜀: ${item.memo}`);
        runStats.completed.push({ num: displayNum, id: item.id, memo: item.memo, preexisting: true });
        runStats.lastCompletedNum = displayNum;
        progress(displayNum, totalOriginal);
        continue;
      }

      // ── 안전 게이트: 처리량 캡·롱레스트·마라톤 ──
      const gate = await safetyGate();
      if (gate === 'stop') { if (!runStats.stopReason) runStats.stopReason = 'daily_limit'; state = 'stopped'; break; }
      if (state === 'stopped' || state === 'force_stopped') break;

      log(`\n[${displayNum}/${totalOriginal}] ${item.id} | ${item.memo}`);

      // ── 항목 단위 재시도 (re-make) + 차단 복구 ──
      let success = false, dayStop = false, dlFailed = false;
      for (let attempt = 1; attempt <= maxItemAttempts; attempt++) {
        if (state === 'stopped' || state === 'force_stopped') break;

        if (attempt > 1) {
          const w = Math.round(rand(30000, 90000) * safety.slowdown);
          log(`🔁 재시도 ${attempt}/${maxItemAttempts} — ${Math.round(w / 1000)}초 대기 후`);
          await interruptibleWait(w);
          if (state === 'stopped' || state === 'force_stopped') break;
        }

        // 차단 사전 체크 → 복구 흐름
        if (detectBlocked()) {
          const r = await handleBlock('이상활동/캡차');
          if (r === 'stop') { dayStop = true; break; }
          attempt = 0; continue;   // 복구됨 → 이 항목을 프로브로 다시(시도 횟수 리셋)
        }

        // 1) 프롬프트 입력 (stage2면 @[에셋] 첨부 포함)
        const ok = await inputPrompt(item.prompt, stage);
        if (state === 'force_stopped') break;
        if (!ok) { log('❌ 입력 실패 — 재시도'); continue; }
        const finalText = await getEditorText();
        log(`📄 확인: "${finalText.substring(0, 50)}${finalText.length > 50 ? '...' : ''}"`);

        // 2) 사용자 Generate 클릭 대기
        const beforeIds = getCurrentTileIds();
        showWaitOverlay(displayNum, totalOriginal, item);
        state = 'waiting_user';
        log('⏸️ Generate 버튼을 직접 눌러주세요...');
        const newTileIds = await waitForUserGenerate(beforeIds);
        removeWaitOverlay();
        if (state === 'stopped' || state === 'force_stopped') break;
        if (!newTileIds) {
          log('⏱️ 클릭 대기 타임아웃 (20분) — 정지');
          runStats.stopReason = 'user_timeout';
          state = 'stopped';
          break;
        }
        state = 'running';
        log(`✨ Generate 감지! 새 타일 ${newTileIds.length}개`);

        // 3) 생성 완료 대기 (x1 기본 6분) — 완료/0장/차단 세분
        const { results, timedOut, forced, blocked } =
          await waitForTilesComplete(newTileIds, expectedImageCount, genTimeoutMs);
        if (forced || state === 'force_stopped') break;
        const urls = Object.values(results);

        // 차단 신호 → 복구 흐름 (더 두드리지 않음)
        if (blocked || detectBlocked()) {
          const r = await handleBlock('생성 중 이상활동');
          if (r === 'stop') { dayStop = true; break; }
          attempt = 0; continue;   // 프로브 재시도
        }

        if (urls.length === 0) {
          runStats.consecutiveFails += 1;
          log(`⚠️ 0장 생성 (${timedOut ? '타임아웃' : '실패'}) — 연속 ${runStats.consecutiveFails}`);
          // 2연속 0장 = 차단 의심 → 안전 복구 흐름
          if (runStats.consecutiveFails >= 2) {
            const r = await handleBlock('연속 생성 실패(차단 의심)');
            if (r === 'stop') { dayStop = true; break; }
            attempt = 0; continue;
          }
          continue;   // 단일 실패 → 같은 항목 재시도(일시적 오류 추정)
        }

        // 생성 성공 → 원장에 기록(다운로드 전이라도 '생성됨')
        ledgerSet(ledgerKey(item), { gen: true });
        // 원본 다운로드. 실패 시 '같은 타일'로 다운로드만 재시도(재생성 아님)
        runStats.consecutiveFails = 0;
        state = 'downloading';
        const tids = Object.keys(results);
        let dlAll = true;
        for (let k = 0; k < tids.length; k++) {
          const base = buildFilenameBase(item, k, tids.length);
          let dlok = false;
          for (let da = 1; da <= 3 && !dlok; da++) {
            if (state === 'force_stopped') break;
            await behaviorNoise();               // 다운로드 전 행동 노이즈
            dlok = await downloadViaMenu(tids[k], base);
            if (!dlok && da < 3) { log(`⤵️ 다운로드 재시도 ${da + 1}/3 (같은 이미지 — 재생성 아님)`); await wait(1500, 3000); }
          }
          if (!dlok) dlAll = false;
          await wait(800, 1500);
        }
        state = 'running';

        if (!dlAll) {
          // 생성은 됐으나 다운로드 실패 → 완료로 치지 않음. 단, 재생성도 안 함(Flow 중복 방지)
          log(`⛔ [${displayNum}] 생성됐지만 다운로드 실패 — 미완료(재생성 안 함). 메뉴 셀렉터 점검 필요`);
          dlFailed = true;
          break;   // 이 항목 종료(재생성 X)
        }

        // 다운로드까지 성공해야 '완료' 기록 (원장에도 dl:true)
        ledgerSet(ledgerKey(item), { gen: true, dl: true });
        runStats.lastCompletedNum = displayNum;
        runStats.lastCompletedItem = item;
        runStats.completed.push({ num: displayNum, id: item.id, memo: item.memo });

        // 안전 카운터 갱신
        safety.genTimes.push(Date.now());
        safety.itemsSinceRest += 1;
        await bumpDayCount();
        if (safety.inEpisode) {
          safety.inEpisode = false; safety.episodes += 1; safety.cooldownTier = 0;
          log(`✅ 차단 해제 확인 — 정상 재개 (세션 차단 ${safety.episodes}회)`);
          if (safety.episodes >= SAFETY.blockEpisodesStop) {
            log('🛑 세션 내 2회 차단 — 계정 보호 위해 오늘은 종료 (다시 시작하면 빠진 것만)');
            dayStop = true;
          }
        }
        success = true;
        break;
      }

      if (dayStop) { if (!runStats.stopReason) runStats.stopReason = 'daily_limit'; state = 'stopped'; }
      if (!success && state === 'running') {
        if (dlFailed) log(`⛔ [${displayNum}] 다운로드 실패로 미완료 (생성은 됨 · 중복방지 위해 재생성 안 함)`);
        else log(`⏭️ [${displayNum}] ${maxItemAttempts}회 모두 실패 — 건너뜀 (재실행 시 다시 시도)`);
        runStats.skipped.push({ num: displayNum, id: item.id, memo: item.memo, downloadFailed: dlFailed });
      }
      progress(displayNum, totalOriginal);
      if (state === 'stopped' || state === 'force_stopped') break;

      // 항목 간 사람 같은 휴식 + 행동 노이즈
      await behaviorNoise();
      await interruptibleWait(humanRestMs());
    }

    removeWaitOverlay();
    removeBlockedOverlay();

    // ── 종료 처리 ──
    const wasForced = (state === 'force_stopped');
    const wasUserStop = (state === 'stopped' && !runStats.stopReason);
    state = 'idle';
    if (wasForced) runStats.stopReason = 'force_stop';
    else if (wasUserStop) runStats.stopReason = 'user_stop';
    else if (!runStats.stopReason) runStats.stopReason = 'completed';

    log('\n━━━━━━━━━━━━━━━━━━━━');
    log(`🎉 ${stage}단계 종료 (${runStats.stopReason})`);
    log(`   완료 ${runStats.completed.length} · 건너뜀(실패) ${runStats.skipped.length}`);
    log('━━━━━━━━━━━━━━━━━━━━');

    showEndOverlay(totalOriginal);
    done();
  }

  // ---------- 메시지 핸들러 ----------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.action === 'ping') {
      const hasEditor = !!getEditor();
      sendResponse({ ok: true, hasEditor, state });
      return true;
    }
    if (msg.action === 'start') {
      prompts  = msg.prompts || [];
      settings = msg.settings || {};
      if (prompts.length === 0) {
        sendResponse({ ok: false, error: '프롬프트 없음' });
        return true;
      }
      runAutomation();
      sendResponse({ ok: true });
      return true;
    }
    if (msg.action === 'stop') {
      // 중지 동작 분기:
      //   - downloading: 다운로드 중이면 마무리 후 종료 ("마무리 중...")
      //   - 그 외(waiting_user, running 입력 단계): 즉시 중지
      if (state === 'downloading') {
        state = 'stopped';
        log('⏹️ 중지 요청 — 현재 다운로드 마무리 후 종료합니다');
        sendResponse({ ok: true, finishing: true });
      } else {
        state = 'stopped';
        removeWaitOverlay();
        log('⏹️ 중지 요청 — 자동화를 정지합니다');
        sendResponse({ ok: true, finishing: false });
      }
      return true;
    }
    if (msg.action === 'forceStop') {
      // 강제 종료: 어떤 상태든 즉시 중단
      state = 'force_stopped';
      removeWaitOverlay();
      log('⛔ 강제 종료 — 모든 작업을 즉시 중단합니다');
      sendResponse({ ok: true });
      return true;
    }
    if (msg.action === 'getStatus') {
      sendResponse({ ok: true, state, finishing: (state === 'downloading') });
      return true;
    }
    if (msg.action === 'closeEndOverlay') {
      removeEndOverlay();
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  // 초기 핑
  setTimeout(async () => {
    const r = await callBridge('ping', {}, 1000);
    if (r.ok) {
      console.log('[FlowHelper]', `✅ 준비됨 (에디터: ${r.hasEditor ? 'OK' : '미감지'})`);
    } else {
      console.log('[FlowHelper]', '⚠️ page_bridge 통신 실패 — 페이지 새로고침 필요');
    }
  }, 1000);
})();
