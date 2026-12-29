/**
 * Gmail 실시간 워처 (Google Apps Script, V8).
 * 새 안 읽은 메일이 있으면 GitHub Actions gmail.yml을 workflow_dispatch로 실행한다.
 * 메일은 메시지 ID와 안 읽음 여부만 읽는다. 제목·본문·발신자는 읽지 않는다.
 *
 * 설정: 스크립트 속성에 GITHUB_TOKEN(Fine-grained PAT)을 넣고
 * seedCurrentUnreadCache() → installMinuteTrigger() 순서로 1회씩 실행한다.
 */

const DEFAULT_OWNER = 'Heo-zip';
const DEFAULT_REPO = 'daily-thing';
const DEFAULT_WORKFLOW_FILE = 'gmail.yml';
const DEFAULT_REF = 'main';
const GMAIL_SEARCH_QUERY = 'in:inbox is:unread newer_than:3d -category:promotions -category:social';
const MAX_THREADS_PER_CHECK = 30;
const MAX_SEEN_IDS = 200;
const COOLDOWN_MS = 60000;
const MAX_DAILY_DISPATCHES = 40;
const LOCK_WAIT_MS = 5000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function checkNewMailAndDispatch() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    logEvent_('INFO', 'watcher.skip', { reason: 'lock_busy' });
    return { status: 'lock_busy' };
  }
  try {
    return dispatchIfNewMail_();
  } finally {
    lock.releaseLock();
  }
}

function dispatchIfNewMail_() {
  const startedAt = Date.now();
  const props = PropertiesService.getScriptProperties();
  const ids = collectUnreadMessageIds();
  const seenIds = readSeenIds_(props);
  const newIds = findNewIds_(ids, seenIds);

  if (newIds.length === 0) {
    logEvent_('INFO', 'watcher.skip', {
      reason: 'no_new_mail',
      unreadCount: ids.length,
      durationMs: Date.now() - startedAt,
    });
    return { status: 'no_new_mail', unreadCount: ids.length, newCount: 0 };
  }

  const nowMs = Date.now();
  const lastDispatchMs = readLastDispatchMs_(props, nowMs);
  if (nowMs - lastDispatchMs < COOLDOWN_MS) {
    logEvent_('INFO', 'watcher.skip', {
      reason: 'cooldown',
      newCount: newIds.length,
      durationMs: Date.now() - startedAt,
    });
    return { status: 'cooldown', newCount: newIds.length };
  }

  const todayKst = new Date(nowMs + KST_OFFSET_MS).toISOString().slice(0, 10);
  const daily = readDailyCount_(props);
  if (daily.date === todayKst && daily.count >= MAX_DAILY_DISPATCHES) {
    logEvent_('WARN', 'watcher.skip', {
      reason: 'daily_limit',
      dailyCount: daily.count,
      durationMs: Date.now() - startedAt,
    });
    return { status: 'daily_limit', dailyCount: daily.count, newCount: newIds.length };
  }

  const token = (props.getProperty('GITHUB_TOKEN') || '').trim();
  if (!token) {
    logEvent_('ERROR', 'watcher.config.error', { reason: 'missing_github_token' });
    return { status: 'missing_token', newCount: newIds.length };
  }

  const config = {
    owner: readOptionalProp_(props, 'GITHUB_OWNER', DEFAULT_OWNER),
    repo: readOptionalProp_(props, 'GITHUB_REPO', DEFAULT_REPO),
    workflowFile: readOptionalProp_(props, 'GITHUB_WORKFLOW_FILE', DEFAULT_WORKFLOW_FILE),
    ref: readOptionalProp_(props, 'GITHUB_REF', DEFAULT_REF),
  };
  const url =
    'https://api.github.com/repos/' +
    encodeURIComponent(config.owner) +
    '/' +
    encodeURIComponent(config.repo) +
    '/actions/workflows/' +
    encodeURIComponent(config.workflowFile) +
    '/dispatches';

  let httpStatus;
  let errorName;
  try {
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'daily-thing-gas-watcher/1.0',
      },
      payload: JSON.stringify({
        ref: config.ref,
        inputs: { trigger_source: 'gas_realtime' },
      }),
      muteHttpExceptions: true,
    });
    httpStatus = res.getResponseCode();
  } catch (error) {
    // 예외 메시지에는 요청 정보가 섞일 수 있어 이름만 남긴다.
    errorName = (error && error.name) || 'unknown';
  }

  if (httpStatus !== 204) {
    logEvent_('ERROR', 'watcher.dispatch.error', {
      status: httpStatus,
      errorName: errorName,
      durationMs: Date.now() - startedAt,
    });
    return { status: 'dispatch_failed', httpStatus: httpStatus };
  }

  const seenCount = saveSeenIds_(props, seenIds.concat(newIds));
  const nextCount = (daily.date === todayKst ? daily.count : 0) + 1;
  props.setProperty('WATCHER_LAST_DISPATCH_MS', String(nowMs));
  props.setProperty('WATCHER_DAILY_COUNT', JSON.stringify({ date: todayKst, count: nextCount }));
  logEvent_('INFO', 'watcher.dispatch.ok', {
    newCount: newIds.length,
    seenCount: seenCount,
    dailyCount: nextCount,
    status: 204,
    durationMs: Date.now() - startedAt,
  });
  return { status: 'dispatched', newCount: newIds.length, dailyCount: nextCount };
}

function collectUnreadMessageIds() {
  const ids = new Set();
  GmailApp.search(GMAIL_SEARCH_QUERY, 0, MAX_THREADS_PER_CHECK).forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      if (msg.isUnread()) ids.add(msg.getId());
    });
  });
  return Array.from(ids);
}

function dryRunCheck() {
  const ids = collectUnreadMessageIds();
  const props = PropertiesService.getScriptProperties();
  const seenIds = readSeenIds_(props);
  const newCount = findNewIds_(ids, seenIds).length;
  const nowMs = Date.now();
  const hasToken = Boolean((props.getProperty('GITHUB_TOKEN') || '').trim());
  const lastDispatchMs = readLastDispatchMs_(props, nowMs);
  const inCooldown = nowMs - lastDispatchMs < COOLDOWN_MS;
  const todayKst = new Date(nowMs + KST_OFFSET_MS).toISOString().slice(0, 10);
  const daily = readDailyCount_(props);
  const atDailyLimit = daily.date === todayKst && daily.count >= MAX_DAILY_DISPATCHES;
  const result = {
    status: 'dry_run',
    unreadCount: ids.length,
    newCount: newCount,
    seenCount: seenIds.length,
    wouldDispatch: newCount > 0 && hasToken && !inCooldown && !atDailyLimit,
  };
  logEvent_('INFO', 'watcher.dry_run', result);
  return result;
}

function seedCurrentUnreadCache() {
  const props = PropertiesService.getScriptProperties();
  const ids = collectUnreadMessageIds();
  // 지금도 안 읽은 ID는 배열 끝으로 옮겨 FIFO에서 먼저 밀려나지 않게 한다.
  const currentSet = new Set(ids);
  const existingWithoutCurrent = readSeenIds_(props).filter(function (id) {
    return !currentSet.has(id);
  });
  const savedCount = saveSeenIds_(props, existingWithoutCurrent.concat(ids));
  const result = {
    status: 'seeded',
    seededCount: Math.min(ids.length, MAX_SEEN_IDS),
    seenCount: savedCount,
  };
  logEvent_('INFO', 'watcher.seeded', result);
  return result;
}

function resetWatcherCache() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('WATCHER_SEEN_IDS');
  props.deleteProperty('WATCHER_LAST_DISPATCH_MS');
  props.deleteProperty('WATCHER_DAILY_COUNT');
  const result = { status: 'cache_reset' };
  logEvent_('INFO', 'watcher.cache_reset', result);
  return result;
}

function installMinuteTrigger() {
  const removedCount = deleteWatcherTriggers_();
  ScriptApp.newTrigger('checkNewMailAndDispatch').timeBased().everyMinutes(1).create();
  const result = { status: 'trigger_installed', removedCount: removedCount };
  logEvent_('INFO', 'watcher.trigger_installed', result);
  return result;
}

function removeWatcherTriggers() {
  const result = { status: 'triggers_removed', removedCount: deleteWatcherTriggers_() };
  logEvent_('INFO', 'watcher.triggers_removed', result);
  return result;
}

function deleteWatcherTriggers_() {
  const triggers = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return trigger.getHandlerFunction() === 'checkNewMailAndDispatch';
  });
  triggers.forEach(function (trigger) {
    ScriptApp.deleteTrigger(trigger);
  });
  return triggers.length;
}

function findNewIds_(ids, seenIds) {
  const seen = new Set(seenIds);
  return ids.filter(function (id) {
    return !seen.has(id);
  });
}

function readOptionalProp_(props, key, fallback) {
  return (props.getProperty(key) || '').trim() || fallback;
}

function readLastDispatchMs_(props, nowMs) {
  const raw = props.getProperty('WATCHER_LAST_DISPATCH_MS');
  if (raw === null || raw === undefined || String(raw).trim() === '') return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > nowMs) {
    logEvent_('WARN', 'watcher.state.corrupt', { key: 'WATCHER_LAST_DISPATCH_MS' });
    return 0;
  }
  return parsed;
}

function readSeenIds_(props) {
  const raw = props.getProperty('WATCHER_SEEN_IDS');
  if (String(raw || '').trim() === '') return [];
  const value = parseJson_(raw);
  if (!Array.isArray(value)) {
    logEvent_('WARN', 'watcher.state.corrupt', { key: 'WATCHER_SEEN_IDS' });
    return [];
  }
  const ids = value.filter(function (id) {
    return typeof id === 'string' && id.length > 0;
  });
  if (ids.length !== value.length) {
    logEvent_('WARN', 'watcher.state.corrupt', { key: 'WATCHER_SEEN_IDS' });
  }
  return ids;
}

function readDailyCount_(props) {
  const empty = { date: '', count: 0 };
  const raw = props.getProperty('WATCHER_DAILY_COUNT');
  if (String(raw || '').trim() === '') return empty;
  const value = parseJson_(raw);
  if (
    value &&
    typeof value.date === 'string' &&
    Number.isInteger(value.count) &&
    value.count >= 0
  ) {
    return value;
  }
  logEvent_('WARN', 'watcher.state.corrupt', { key: 'WATCHER_DAILY_COUNT' });
  return empty;
}

// shortcut: 안 읽은 메시지가 MAX_SEEN_IDS를 넘으면 밀려난 ID가 다시 신규로 잡힌다(일일 상한이 막음).
// 자주 발생하면 상한을 올린다(속성 값 1개는 약 9KB 제한).
function saveSeenIds_(props, ids) {
  const trimmed = Array.from(new Set(ids)).slice(-MAX_SEEN_IDS);
  props.setProperty('WATCHER_SEEN_IDS', JSON.stringify(trimmed));
  return trimmed.length;
}

function parseJson_(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    logEvent_('WARN', 'watcher.state.corrupt', { errorName: (error && error.name) || 'unknown' });
    return null;
  }
}

function logEvent_(level, event, fields) {
  const parts = ['[' + level + '] [gas.gmail-watcher] ' + event];
  Object.keys(fields).forEach(function (key) {
    if (fields[key] !== undefined) parts.push(key + '=' + fields[key]);
  });
  Logger.log(parts.join(' '));
}
