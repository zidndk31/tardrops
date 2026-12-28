import { Actions, ServiceMode, getTargetGame } from '../shared/constants.js';
import { STORAGE_KEYS, getAllState } from '../shared/state.js';

const els = {
  authDot: document.getElementById('authDot'),
  authText: document.getElementById('authText'),
  btnLogin: document.getElementById('btnLogin'),
  serviceBadge: document.getElementById('serviceBadge'),
  segButtons: Array.from(document.querySelectorAll('.seg-btn')),
  btnToggle: document.getElementById('btnToggle'),
  btnCheckNow: document.getElementById('btnCheckNow'),
  btnSwitchChannel: document.getElementById('btnSwitchChannel'),
  statusCardTitle: document.getElementById('statusCardTitle'),
  playerStateChip: document.getElementById('playerStateChip'),
  btnCurrentChannel: document.getElementById('btnCurrentChannel'),
  btnReadyMetric: document.getElementById('btnReadyMetric'),
  readyCount: document.getElementById('readyCount'),
  readySubBadge: document.getElementById('readySubBadge'),
  progressBarWrap: document.getElementById('progressBarWrap'),
  progressBarFill: document.getElementById('progressBarFill'),
  dropProgress: document.getElementById('dropProgress'),
  btnClaimDrops: document.getElementById('btnClaimDrops'),
  btnShowList: document.getElementById('btnShowList'),
  btnOpenInventory: document.getElementById('btnOpenInventory'),
  claimFeedback: document.getElementById('claimFeedback'),
  perfStats: document.getElementById('perfStats'),
  inputStreamers: document.getElementById('inputStreamers'),
  btnToggleLogs: document.getElementById('btnToggleLogs'),
  logHeaderText: document.getElementById('logHeaderText'),
  btnClearLogs: document.getElementById('btnClearLogs'),
  logModal: document.getElementById('logModal'),
  logModalTitle: document.getElementById('logModalTitle'),
  btnModalClearLogs: document.getElementById('btnModalClearLogs'),
  btnCloseLogModal: document.getElementById('btnCloseLogModal'),
  logViewer: document.getElementById('logViewer'),
  listModal: document.getElementById('listModal'),
  modalTitle: document.getElementById('modalTitle'),
  modalBody: document.getElementById('modalBody'),
  btnCloseModal: document.getElementById('btnCloseModal'),
  btnModalClaim: document.getElementById('btnModalClaim'),
  btnModalOpenInv: document.getElementById('btnModalOpenInv')
};

let latestSnapshot = null;
let streamerSaveTimer = null;

function sendAction(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload });
}

function render(snapshot) {
  latestSnapshot = snapshot;
  const { status, runtime, prefs } = snapshot;
  const target = getTargetGame(prefs.targetGame);
  const isRunning = status.mode !== ServiceMode.IDLE;

  // Auth status
  if (status.loggedIn && !status.needsLogin) {
    els.authDot.className = 'auth-dot auth-ok';
    els.authText.textContent = status.loggedInUsername
      ? `트위치 로그인됨 (${status.loggedInUsername})`
      : '트위치 로그인됨';
    els.btnLogin.classList.add('hidden');
  } else {
    els.authDot.className = 'auth-dot auth-warn';
    els.authText.textContent = '트위치 로그인 필요';
    els.btnLogin.classList.remove('hidden');
  }

  // Service badge & toggle CTA
  if (status.mode === ServiceMode.WATCHING) {
    els.serviceBadge.textContent = '시청 중';
    els.serviceBadge.className = 'badge badge-running';
  } else if (status.mode === ServiceMode.CHECKING) {
    els.serviceBadge.textContent = '확인 중';
    els.serviceBadge.className = 'badge badge-waiting';
  } else if (status.mode === ServiceMode.WAITING_FOR_DROPS) {
    if (status.allDropsCompleted) {
      els.serviceBadge.textContent = '달성 완료';
      els.serviceBadge.className = 'badge badge-running';
    } else {
      els.serviceBadge.textContent = '대기 중';
      els.serviceBadge.className = 'badge badge-waiting';
    }
  } else {
    els.serviceBadge.textContent = '중지됨';
    els.serviceBadge.className = 'badge badge-idle';
  }

  els.btnToggle.textContent = isRunning ? '자동 실행 중지' : '자동 실행 시작';
  els.btnToggle.classList.toggle('stop', isRunning);

  els.btnCheckNow.disabled = !isRunning;
  els.btnSwitchChannel.disabled = status.mode !== ServiceMode.WATCHING;

  // Target game toggle
  for (const btn of els.segButtons) {
    btn.classList.toggle('active', btn.dataset.game === target.prefValue);
  }
  els.statusCardTitle.textContent = `실시간 현황 · ${target.shortBadge}`;
  els.playerStateChip.textContent = status.playerState || '대기 중';

  // Channel button
  els.btnCurrentChannel.textContent = status.currentChannel || '-';
  els.btnCurrentChannel.disabled = !(
    status.mode === ServiceMode.WATCHING && Number.isInteger(runtime.watchTabId)
  );

  // Drop counts
  if (status.totalDropCount > 0) {
    els.readyCount.textContent = `${status.completedDropCount} / ${status.totalDropCount}개`;
  } else if (status.readyToClaimCount > 0) {
    els.readyCount.textContent = `${status.readyToClaimCount}개`;
  } else {
    els.readyCount.textContent = '0개';
  }

  els.readyCount.className = 'metric-value';
  if (status.allDropsCompleted) {
    els.readyCount.classList.add('ok');
  } else if (status.completedDropCount > 0 || status.readyToClaimCount > 0) {
    els.readyCount.classList.add('gold');
  } else {
    els.readyCount.classList.add('muted');
  }

  const claimedShown = (status.claimedDropNames || []).length;
  if (status.readyToClaimCount > 0 && claimedShown > 0) {
    els.readySubBadge.textContent = `수령 대기 ${status.readyToClaimCount} · 수령 ${claimedShown}`;
    els.readySubBadge.classList.remove('hidden');
  } else if (status.readyToClaimCount > 0) {
    els.readySubBadge.textContent = `수령 대기 ${status.readyToClaimCount}개`;
    els.readySubBadge.classList.remove('hidden');
  } else if (status.allDropsCompleted && status.totalDropCount > 0) {
    els.readySubBadge.textContent = '전체 달성 · 시청 중단';
    els.readySubBadge.classList.remove('hidden');
  } else if (claimedShown > 0) {
    els.readySubBadge.textContent = `수령 완료 ${claimedShown}개`;
    els.readySubBadge.classList.remove('hidden');
  } else {
    els.readySubBadge.classList.add('hidden');
  }

  // Progress bar
  if (status.totalDropCount > 0) {
    const pct = Math.min(
      100,
      Math.round((status.completedDropCount / status.totalDropCount) * 100)
    );
    els.progressBarWrap.classList.remove('hidden');
    els.progressBarFill.style.width = `${pct}%`;
  } else {
    els.progressBarWrap.classList.add('hidden');
  }

  els.dropProgress.textContent = status.dropProgressText || '진행 중인 드롭스 없음';

  // Claim buttons
  const updateClaimBtn = (btn) => {
    btn.disabled = Boolean(status.claimInProgress);
    if (status.claimInProgress) {
      btn.textContent = '수령 중...';
      btn.classList.add('ready');
    } else if (status.readyToClaimCount > 0) {
      btn.textContent = `지금 수령하기 (${status.readyToClaimCount})`;
      btn.classList.add('ready');
    } else {
      btn.textContent = '지금 수령하기';
      btn.classList.remove('ready');
    }
  };
  updateClaimBtn(els.btnClaimDrops);
  updateClaimBtn(els.btnModalClaim);

  const listTotal =
    (status.readyDropNames?.length || 0) +
    (status.inProgressDropNames?.length || 0) +
    (status.claimedDropNames?.length || 0);
  if (status.totalDropCount > 0) {
    els.btnShowList.textContent = `목록 (${status.completedDropCount}/${status.totalDropCount})`;
  } else if (listTotal > 0) {
    els.btnShowList.textContent = `목록 (${listTotal})`;
  } else {
    els.btnShowList.textContent = '달성 목록';
  }

  if (status.lastClaimMessage) {
    els.claimFeedback.textContent = status.lastClaimMessage;
    els.claimFeedback.classList.remove('hidden');
  } else {
    els.claimFeedback.classList.add('hidden');
  }

  els.perfStats.textContent = status.perfStatsText || '-';

  // Keep preferred streamer input synced unless actively focused
  if (document.activeElement !== els.inputStreamers) {
    els.inputStreamers.value = prefs.preferredStreamersRaw || '';
  }

  // Logs
  const logs = status.logs || [];
  els.logHeaderText.textContent = `실행 로그 (${logs.length}건)`;
  els.logModalTitle.textContent = `실행 로그 (${logs.length}건)`;
  if (!els.logModal.classList.contains('hidden')) {
    els.logViewer.textContent =
      logs.length > 0 ? [...logs].reverse().join('\n') : '기록된 로그가 없습니다.';
  }

  // Refresh modal if open
  if (!els.listModal.classList.contains('hidden')) {
    renderDropListModal(status);
  }
}

function renderDropListModal(status) {
  els.modalTitle.textContent =
    status.totalDropCount > 0
      ? `드롭스 목록 (${status.completedDropCount}/${status.totalDropCount} 달성)`
      : '드롭스 목록';

  const makeGroup = (title, cls, items, emptyText) => {
    const wrap = document.createElement('div');
    const h = document.createElement('div');
    h.className = `drop-group-title ${cls}`;
    h.textContent = `${title} (${items.length}개)`;
    wrap.appendChild(h);

    if (items.length === 0) {
      const p = document.createElement('div');
      p.className = 'drop-empty';
      p.textContent = emptyText;
      wrap.appendChild(p);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'drop-list';
      for (const item of items) {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      }
      wrap.appendChild(ul);
    }
    return wrap;
  };

  els.modalBody.innerHTML = '';
  els.modalBody.appendChild(
    makeGroup('달성 완료 · 수령 대기', 'ready', status.readyDropNames || [], '수령 대기 중인 드롭스 없음')
  );
  els.modalBody.appendChild(
    makeGroup(
      '진행 중',
      '',
      status.inProgressDropNames || [],
      status.allDropsCompleted ? '모두 달성 완료!' : '진행 중인 드롭스 없음'
    )
  );
  els.modalBody.appendChild(
    makeGroup('수령 완료', 'claimed', status.claimedDropNames || [], '수령 완료 내역 없음')
  );
}

async function init() {
  try {
    const snap = await sendAction(Actions.GET_SNAPSHOT);
    if (snap?.ok) render(snap);
  } catch (_) {
    const fallback = await getAllState();
    render(fallback);
  }
}

// Live reactive updates from chrome.storage (coalesced per animation frame to avoid render thrashing)
let refreshQueued = false;
function schedulePopupRefresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    getAllState().then(render).catch(() => {});
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (
    changes[STORAGE_KEYS.STATUS] ||
    changes[STORAGE_KEYS.RUNTIME] ||
    changes[STORAGE_KEYS.PREFS]
  ) {
    schedulePopupRefresh();
  }
});

// Event Listeners
els.btnLogin.addEventListener('click', () => {
  sendAction(Actions.OPEN_LOGIN);
});

for (const btn of els.segButtons) {
  btn.addEventListener('click', () => {
    sendAction(Actions.UPDATE_TARGET_GAME, { targetGame: btn.dataset.game });
  });
}

let toggleBusy = false;
els.btnToggle.addEventListener('click', async () => {
  if (toggleBusy) return;
  toggleBusy = true;
  els.btnToggle.disabled = true;
  try {
    const mode = latestSnapshot?.status?.mode || ServiceMode.IDLE;
    if (mode !== ServiceMode.IDLE) {
      await sendAction(Actions.STOP);
    } else {
      const res = await sendAction(Actions.START);
      if (res?.reason === 'NOT_LOGGED_IN') {
        await sendAction(Actions.OPEN_LOGIN);
      }
    }
  } finally {
    toggleBusy = false;
    els.btnToggle.disabled = false;
  }
});

els.btnCheckNow.addEventListener('click', async () => {
  els.btnCheckNow.disabled = true;
  try {
    await sendAction(Actions.CHECK_NOW);
  } finally {
    const isRunning = (latestSnapshot?.status?.mode || ServiceMode.IDLE) !== ServiceMode.IDLE;
    els.btnCheckNow.disabled = !isRunning;
  }
});

els.btnSwitchChannel.addEventListener('click', async () => {
  els.btnSwitchChannel.disabled = true;
  try {
    await sendAction(Actions.SWITCH_CHANNEL);
  } finally {
    els.btnSwitchChannel.disabled =
      (latestSnapshot?.status?.mode || ServiceMode.IDLE) !== ServiceMode.WATCHING;
  }
});

els.btnCurrentChannel.addEventListener('click', () => {
  sendAction(Actions.FOCUS_WATCH_TAB);
});

const triggerClaim = () => {
  sendAction(Actions.CLAIM_DROPS);
};
els.btnClaimDrops.addEventListener('click', triggerClaim);
els.btnModalClaim.addEventListener('click', triggerClaim);

const openInv = () => {
  sendAction(Actions.OPEN_INVENTORY);
};
els.btnOpenInventory.addEventListener('click', openInv);
els.btnModalOpenInv.addEventListener('click', openInv);

const openListModal = () => {
  if (latestSnapshot?.status) {
    renderDropListModal(latestSnapshot.status);
  }
  els.listModal.classList.remove('hidden');
};
els.btnShowList.addEventListener('click', openListModal);
els.btnReadyMetric.addEventListener('click', openListModal);

els.btnCloseModal.addEventListener('click', () => {
  els.listModal.classList.add('hidden');
});

els.listModal.addEventListener('click', (ev) => {
  if (ev.target === els.listModal) {
    els.listModal.classList.add('hidden');
  }
});

els.inputStreamers.addEventListener('input', () => {
  clearTimeout(streamerSaveTimer);
  streamerSaveTimer = setTimeout(() => {
    sendAction(Actions.UPDATE_PREFERRED_STREAMERS, {
      value: els.inputStreamers.value
    });
  }, 300);
});

els.btnToggleLogs.addEventListener('click', () => {
  const logs = latestSnapshot?.status?.logs || [];
  els.logModalTitle.textContent = `실행 로그 (${logs.length}건)`;
  els.logViewer.textContent =
    logs.length > 0 ? [...logs].reverse().join('\n') : '기록된 로그가 없습니다.';
  els.logModal.classList.remove('hidden');
});

els.btnCloseLogModal.addEventListener('click', () => {
  els.logModal.classList.add('hidden');
});

els.logModal.addEventListener('click', (ev) => {
  if (ev.target === els.logModal) {
    els.logModal.classList.add('hidden');
  }
});

const handleClearLogs = () => {
  sendAction(Actions.CLEAR_LOGS);
};
els.btnClearLogs.addEventListener('click', handleClearLogs);
els.btnModalClearLogs.addEventListener('click', handleClearLogs);

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (!els.listModal.classList.contains('hidden')) {
      els.listModal.classList.add('hidden');
    } else if (!els.logModal.classList.contains('hidden')) {
      els.logModal.classList.add('hidden');
    }
  }
});

init();
