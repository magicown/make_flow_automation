// ============================================================
// sidepanel.js — v5.0
//   - 1/2단계 탭 독립 운영
//   - 시작 번호 필터링 (옵션 2: 원본 기준 진행률)
//   - TXT 불러오기 / 내용 지우기 / 수량 버튼 / 로그 토글
// ============================================================

const $ = (id) => document.getElementById(id);

// ---------- 탭 전환 ----------
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === target));
  });
});

// ---------- 수량 버튼 ----------
// 각 stage별로 현재 선택값을 메모리에 보관 (UI 클릭 시 갱신, 저장 시 사용)
const qtyState = { 1: 1, 2: 1 };

document.querySelectorAll('.qty-btns').forEach(group => {
  const stage = parseInt(group.dataset.stage);
  group.querySelectorAll('.qty-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      group.querySelectorAll('.qty-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      qtyState[stage] = parseInt(btn.dataset.qty);
      saveDraft();
    });
  });
});

function setQty(stage, qty) {
  qtyState[stage] = qty;
  const group = document.querySelector(`.qty-btns[data-stage="${stage}"]`);
  if (!group) return;
  group.querySelectorAll('.qty-btn').forEach(b => {
    b.classList.toggle('active', parseInt(b.dataset.qty) === qty);
  });
}

// ---------- 저장된 값 불러오기 ----------
chrome.storage.local.get(
  ['prompts1', 'prompts2', 'folder1', 'folder2', 'startNum1', 'startNum2', 'qty1', 'qty2'],
  (data) => {
    if (data.prompts1) $('prompts1').value = data.prompts1;
    if (data.prompts2) $('prompts2').value = data.prompts2;
    $('folder1').value   = data.folder1   || '01_에셋';
    $('folder2').value   = data.folder2   || '02_본편';
    $('startNum1').value = data.startNum1 || '001';
    $('startNum2').value = data.startNum2 || '001';
    setQty(1, data.qty1 || 1);
    setQty(2, data.qty2 || 1);
    updateCount(1);
    updateCount(2);
  }
);

function saveDraft() {
  chrome.storage.local.set({
    prompts1:  $('prompts1').value,
    prompts2:  $('prompts2').value,
    folder1:   $('folder1').value,
    folder2:   $('folder2').value,
    startNum1: $('startNum1').value,
    startNum2: $('startNum2').value,
    qty1:      qtyState[1],
    qty2:      qtyState[2],
  });
}

['prompts1','prompts2','folder1','folder2','startNum1','startNum2'].forEach(id => {
  $(id).addEventListener('input', () => {
    saveDraft();
    if (id === 'prompts1') updateCount(1);
    if (id === 'prompts2') updateCount(2);
  });
});

// ---------- 시작 번호 입력 제약 (숫자만) ----------
['startNum1', 'startNum2'].forEach(id => {
  $(id).addEventListener('input', (e) => {
    const cleaned = e.target.value.replace(/[^0-9]/g, '');
    if (cleaned !== e.target.value) e.target.value = cleaned;
  });
});

// ---------- 프롬프트 파서 ----------
// "001 | 강도윤 | Create..." → { id, memo, prompt }
function parsePrompts(text) {
  const lines = text.split('\n');
  const items = [];
  const errors = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^[-=_]{3,}$/.test(line)) continue;

    const firstBar = line.indexOf('|');
    if (firstBar < 0) { errors.push({ lineNo: i+1, text: line, reason: '| 구분자 없음' }); continue; }
    const secondBar = line.indexOf('|', firstBar + 1);
    if (secondBar < 0) { errors.push({ lineNo: i+1, text: line, reason: '| 구분자 부족' }); continue; }

    const id     = line.slice(0, firstBar).trim();
    const memo   = line.slice(firstBar + 1, secondBar).trim();
    const prompt = line.slice(secondBar + 1).trim();
    if (!prompt) { errors.push({ lineNo: i+1, text: line, reason: '본문 비어있음' }); continue; }

    items.push({ id, memo, prompt });
  }
  return { items, errors };
}

function updateCount(stage) {
  const { items, errors } = parsePrompts($(`prompts${stage}`).value);
  const el = $(`count${stage}`);
  if (errors.length > 0) {
    el.textContent = `${items.length}개 감지 / ⚠️ ${errors.length}개 오류`;
    el.classList.add('warn');
  } else {
    el.textContent = `${items.length}개 감지됨`;
    el.classList.remove('warn');
  }
}

// ---------- 에러 표시 ----------
function showError(stage, msg) {
  const el = $(`err${stage}`);
  el.textContent = '⚠️ ' + msg;
  el.classList.add('show');
}
function clearError(stage) {
  $(`err${stage}`).classList.remove('show');
}

// ---------- 진행률 ----------
function setProgress(stage, current, total) {
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  $(`bar${stage}`).style.width = pct + '%';
  $(`pct${stage}`).textContent = pct + '%';
  $(`cnt${stage}`).textContent = `${current} / ${total} 완료`;
}
function resetProgress(stage) {
  $(`bar${stage}`).style.width = '0%';
  $(`pct${stage}`).textContent = '0%';
  $(`cnt${stage}`).textContent = '대기 중';
}

// ---------- 로그 ----------
function colorizeLog(text) {
  // 로그 메시지에 색상 클래스 자동 부여
  if (/^✅|🎉|📥|🖼️/.test(text))           return 'log-success';
  if (/^⚠️|⏸️|⏱️|🧹/.test(text))         return 'log-warn';
  if (/^❌|^⏹️/.test(text))                 return 'log-error';
  if (/^▶|^\[\d+\/\d+\]|^✨|🔎|🎯|🔗/.test(text)) return 'log-info';
  if (/^━+|^📁|^📄|^✏️/.test(text))         return 'log-dim';
  return '';
}

function appendLog(stage, text) {
  const el = $(`log${stage}`);
  const line = document.createElement('div');
  const cls = colorizeLog(text);
  if (cls) line.className = cls;
  line.textContent = text;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}
function clearLog(stage) {
  $(`log${stage}`).innerHTML = '';
}

// 로그 토글
['1','2'].forEach(stage => {
  const tog = $(`logTog${stage}`);
  const box = $(`log${stage}`);
  tog.addEventListener('click', () => {
    const open = box.classList.toggle('open');
    tog.textContent = open ? '▲ 로그 숨기기' : '▼ 로그 보기';
  });
});

// ---------- TXT 불러오기 ----------
['1','2'].forEach(stage => {
  $(`load${stage}`).addEventListener('click', () => $(`file${stage}`).click());
  $(`file${stage}`).addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const ta = $(`prompts${stage}`);
    const replace = !ta.value.trim() || confirm(
      '프롬프트 칸에 이미 내용이 있습니다.\n파일 내용으로 덮어쓸까요?'
    );
    if (!replace) {
      e.target.value = '';  // 같은 파일 다시 선택 가능하게
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      ta.value = ev.target.result;
      saveDraft();
      updateCount(parseInt(stage));
    };
    reader.onerror = () => alert('파일 읽기 실패');
    reader.readAsText(file, 'UTF-8');
    e.target.value = '';
  });

  $(`clear${stage}`).addEventListener('click', () => {
    const ta = $(`prompts${stage}`);
    if (!ta.value.trim()) return;
    if (confirm('프롬프트 칸을 모두 비울까요?')) {
      ta.value = '';
      saveDraft();
      updateCount(parseInt(stage));
    }
  });
});

// ---------- 시작 / 중지 ----------
async function getFlowTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !tab.url.startsWith('https://labs.google/')) return null;
  return tab;
}

async function startStage(stage) {
  clearError(stage);

  // 1) 프롬프트 파싱
  const { items: allItems, errors } = parsePrompts($(`prompts${stage}`).value);
  if (allItems.length === 0) {
    showError(stage, '프롬프트가 없습니다.');
    return;
  }

  // 2) 시작 번호 검증
  const startNumStr = $(`startNum${stage}`).value.trim();
  if (!startNumStr) {
    showError(stage, '시작 번호를 입력해주세요. (예: 001)');
    return;
  }
  const startNumInt = parseInt(startNumStr, 10);
  if (isNaN(startNumInt) || startNumInt < 1) {
    showError(stage, '시작 번호는 1 이상의 숫자여야 합니다.');
    return;
  }

  // 3) 시작 번호 이상인 항목만 필터링 (원본 인덱스 유지)
  //    item.id를 정수로 파싱해서 비교 ("004" → 4, "4" → 4)
  const filtered = [];
  for (let idx = 0; idx < allItems.length; idx++) {
    const item = allItems[idx];
    const itemNum = parseInt(item.id, 10);
    if (isNaN(itemNum)) continue;  // 번호 파싱 불가한 항목 건너뜀
    if (itemNum >= startNumInt) {
      filtered.push({ ...item, originalIndex: idx });
    }
  }

  if (filtered.length === 0) {
    showError(stage, `시작 번호 ${startNumInt} 이상인 프롬프트가 없습니다.`);
    return;
  }

  // 4) Flow 탭 확인
  const tab = await getFlowTab();
  if (!tab) {
    showError(stage, 'labs.google 탭을 활성화해주세요.');
    return;
  }

  // 5) content script ping
  try {
    const pong = await chrome.tabs.sendMessage(tab.id, { action: 'ping' });
    if (!pong || !pong.ok) throw new Error('no response');
    if (!pong.hasEditor) {
      showError(stage, 'Flow 프로젝트 화면을 먼저 여세요.');
      return;
    }
  } catch (e) {
    showError(stage, 'content script 응답 없음. 페이지를 새로고침 해주세요.');
    return;
  }

  // 6) 파싱 오류가 있어도 진행하되, 로그에 알림
  clearLog(stage);
  $(`log${stage}`).classList.add('open');
  $(`logTog${stage}`).textContent = '▲ 로그 숨기기';

  if (errors.length > 0) {
    appendLog(stage, `⚠️ 파싱 오류 ${errors.length}건 (건너뜀):`);
    errors.slice(0, 5).forEach(e => appendLog(stage, `  L${e.lineNo}: ${e.reason} — "${e.text.slice(0, 40)}"`));
    if (errors.length > 5) appendLog(stage, `  ... 외 ${errors.length - 5}건`);
  }

  // 7) 진행률 초기화: 시작 시점에 (startNumInt - 1) 만큼 이미 지난 것으로 표시
  //    예: 총 40개, 시작 4번 → "3 / 40 완료"로 초기 표시 (다음 클릭하면 4가 됨)
  //    하지만 좀 더 직관적이게: "0 / 40"부터 시작해서 4번 끝나면 "4 / 40"
  setProgress(stage, startNumInt - 1, allItems.length);

  setStageUiState(stage, 'running');

  const settings = {
    stage,
    folderName: $(`folder${stage}`).value || (stage === 1 ? '01_에셋' : '02_본편'),
    expectedImageCount: qtyState[stage],
    totalOriginal: allItems.length,   // 원본 전체 개수 (분모)
    startNum: startNumInt,
  };

  try {
    await chrome.tabs.sendMessage(tab.id, {
      action: 'start',
      prompts: filtered,
      settings,
    });
  } catch (e) {
    showError(stage, '전송 실패: ' + e.message);
    setStageUiState(stage, 'idle');
  }
}

let forceStopTimers = {};  // stage별 강제종료 전환 타이머

async function stopStage(stage) {
  const tab = await getFlowTab();
  if (!tab) return;

  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { action: 'stop' });
    if (resp && resp.finishing) {
      // 다운로드 마무리 중 → "마무리 중..." 표시 + 10초 후 강제종료 버튼 노출
      setStageUiState(stage, 'finishing');
      scheduleForceStopButton(stage);
    } else {
      // 즉시 중지됨 → done 메시지가 곧 와서 idle로 전환됨
      setStageUiState(stage, 'finishing');
      // 혹시 done이 안 오는 경우 대비, 짧게 후 강제종료 버튼
      scheduleForceStopButton(stage, 3000);
    }
  } catch (e) {}
}

// "마무리 중..."이 일정 시간 지속되면 리셋 버튼을 "강제 종료"로 전환
function scheduleForceStopButton(stage, delayMs = 10000) {
  clearTimeout(forceStopTimers[stage]);
  forceStopTimers[stage] = setTimeout(() => {
    const resetBtn = $(`reset${stage}`);
    const stopBtn  = $(`stop${stage}`);
    // 아직 마무리 중 상태라면 강제 종료 버튼 노출
    if (stopBtn.style.display === 'block' && stopBtn.disabled) {
      resetBtn.style.display = '';
      resetBtn.textContent = '⛔ 강제 종료';
      resetBtn.classList.add('force-stop');
      resetBtn.onclick = () => forceStopStage(stage);
    }
  }, delayMs);
}

async function forceStopStage(stage) {
  if (!confirm('강제 종료하시겠습니까?\n진행 중인 다운로드가 중단될 수 있습니다.')) return;
  const tab = await getFlowTab();
  if (!tab) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'forceStop' });
  } catch (e) {}
  // 버튼 원복
  const resetBtn = $(`reset${stage}`);
  resetBtn.textContent = '↺ 리셋';
  resetBtn.classList.remove('force-stop');
  resetBtn.onclick = null;
  setStageUiState(stage, 'idle');
}

// ---------- 리셋 ----------
function resetStage(stage) {
  // 진행 중이면 리셋 불가
  if ($(`stop${stage}`).style.display === 'block') {
    return;
  }
  if (!confirm(`${stage}단계 진행률과 로그를 초기화합니다.\n(프롬프트와 설정은 그대로 유지됩니다)`)) {
    return;
  }
  resetProgress(stage);
  clearLog(stage);
  clearError(stage);
  // 로그 영역 닫기
  $(`log${stage}`).classList.remove('open');
  $(`logTog${stage}`).textContent = '▼ 로그 보기';
}

// ---------- UI 상태 전환 ----------
// 'idle' = 대기 (시작/리셋 표시)
// 'running' = 실행 중 (시작 비활성 / 중지 표시)
// 'finishing' = 마무리 중 (시작/중지 모두 비활성)
function setStageUiState(stage, uiState) {
  const startBtn = $(`start${stage}`);
  const stopBtn  = $(`stop${stage}`);
  const resetBtn = $(`reset${stage}`);

  // 강제종료 타이머/버튼 상태 정리
  clearTimeout(forceStopTimers[stage]);
  resetBtn.classList.remove('force-stop');
  resetBtn.onclick = null;

  if (uiState === 'idle') {
    startBtn.disabled = false;
    startBtn.textContent = `▶ ${stage}단계 시작하기`;
    stopBtn.style.display = 'none';
    stopBtn.disabled = false;
    stopBtn.textContent = '⏹ 중지';
    resetBtn.style.display = '';
    resetBtn.textContent = '↺ 리셋';
  } else if (uiState === 'running') {
    startBtn.disabled = true;
    startBtn.textContent = '실행 중...';
    stopBtn.style.display = 'block';
    stopBtn.disabled = false;
    stopBtn.textContent = '⏹ 중지';
    resetBtn.style.display = 'none';
  } else if (uiState === 'finishing') {
    startBtn.disabled = true;
    startBtn.textContent = '마무리 중...';
    stopBtn.style.display = 'block';
    stopBtn.disabled = true;
    stopBtn.textContent = '⏹ 마무리 중...';
    resetBtn.style.display = 'none';
  }
}

$('start1').addEventListener('click', () => startStage(1));
$('start2').addEventListener('click', () => startStage(2));
$('stop1').addEventListener('click',  () => stopStage(1));
$('stop2').addEventListener('click',  () => stopStage(2));
$('reset1').addEventListener('click', () => resetStage(1));
$('reset2').addEventListener('click', () => resetStage(2));

// 생성 원장 초기화 (파일을 지우고 다시 만들 때)
const clearLedgerBtn = $('clearLedger');
if (clearLedgerBtn) clearLedgerBtn.addEventListener('click', () => {
  if (confirm('생성 원장을 초기화할까요?\n(이미 만든 것으로 표시된 기록이 지워집니다.\n디스크에 파일이 없으면 다음 실행 때 다시 생성합니다.)')) {
    chrome.storage.local.remove('fh_ledger', () => alert('생성 원장을 초기화했습니다.'));
  }
});

// ---------- content.js 메시지 수신 ----------
// 현재 활성 탭(어느 stage에 표시할지)을 추적하기 어렵기 때문에,
// content.js가 stage 정보를 메시지에 함께 보내도록 함
chrome.runtime.onMessage.addListener((msg) => {
  const stage = msg.stage || 1;
  if (msg.type === 'log') {
    appendLog(stage, msg.text);
  } else if (msg.type === 'progress') {
    setProgress(stage, msg.current, msg.total);
  } else if (msg.type === 'done') {
    setStageUiState(stage, 'idle');
  }
});
