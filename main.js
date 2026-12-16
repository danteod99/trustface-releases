const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { initDatabase, getDb } = require('./src/db/database');

// ─── Security: Anti-debugging & tamper detection ───────────────────
if (app.isPackaged) {
  // Disable DevTools in production
  app.on('browser-window-created', (_, win) => {
    win.webContents.on('devtools-opened', () => { win.webContents.closeDevTools(); });
  });
  // Prevent command line debugging flags
  app.commandLine.appendSwitch('disable-features', 'DebugMode');
}

// Load .env file for secrets
function loadEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    const content = fs.readFileSync(envPath, 'utf-8');
    for (const line of content.split('\n')) {
      const [key, ...rest] = line.split('=');
      if (key && rest.length) process.env[key.trim()] = rest.join('=').trim();
    }
  } catch { /* .env not found, use process.env */ }
}
loadEnv();
const { launchBrowser, closeBrowser, getActiveBrowsers, onLoginSuccess, onLoginFail, setCapsolverKey, getCapsolverKey, setCaptchaProvider, getCaptchaProvider, setCftProgressCallback } = require('./src/browser/manager');
const {
  autoLike, autoFollow, autoUnfollow, autoViewStories,
  autoVisitProfiles, autoComment, extractFollowers,
  likeByHashtag, likeFeed, likeExplore, watchReels, followByHashtag, sendDM,
  uploadPost, editProfile, buffPost, followSuggestions, searchAndFollow,
  cancelAutomation, getAllAutomationStatus, onAutomationEvent,
} = require('./src/browser/automations');
const { scrapeProfiles, scrapeHashtagEmails, scrapeFollowersData, onScraperEvent } = require('./src/browser/scrapers');
const { checkAccountHealth, checkShadowban } = require('./src/browser/healthcheck');
const { getSupabase } = require('./src/auth/supabase');
const { saveSession, loadSession, clearSession } = require('./src/auth/session');
const { getDeviceFingerprint, getDeviceName, registerDevice } = require('./src/auth/device');
const { getCurrentTier, saveTierCache, loadTierCache } = require('./src/auth/license');
const { isProFeature, requirePro, FREE_PROFILE_LIMIT } = require('./src/auth/gates');
const { startGoogleOAuth, cancelGoogleOAuth } = require('./src/auth/googleOAuth');
const { encrypt: encryptField, decrypt: decryptField } = require('./src/db/crypto');
const { startWarmupExecutor, stopWarmupExecutor } = require('./src/browser/warmup-executor');

let mainWindow;
let currentUser = null;
let cachedTier = 'free';
let tierRevalidationInterval = null;

// ─── Background Scheduler: Task Executor ────────────────────────────
// Maps scheduler action names to their automation functions.

const automationMap = {
  'auto:like': autoLike,
  'auto:follow': autoFollow,
  'auto:unfollow': autoUnfollow,
  'auto:stories': autoViewStories,
  'auto:visit': autoVisitProfiles,
  'auto:comment': autoComment,
  'auto:like-hashtag': likeByHashtag,
  'auto:like-feed': likeFeed,
  'auto:like-explore': likeExplore,
  'auto:watch-reels': watchReels,
  'auto:follow-hashtag': followByHashtag,
  'auto:send-dm': sendDM,
  'auto:extract-followers': extractFollowers,
};

// Track which tasks already ran this minute to prevent duplicate execution.
// Key format: "taskId:YYYY-MM-DD HH:MM"
const schedulerExecutedSet = new Set();
let schedulerInterval = null;

function executeScheduledTasks() {
  const db = getDb();
  const tasks = db.prepare('SELECT * FROM scheduled_tasks WHERE enabled = 1').all();

  if (tasks.length === 0) return;

  const now = new Date();
  const currentHH = String(now.getHours()).padStart(2, '0');
  const currentMM = String(now.getMinutes()).padStart(2, '0');
  const currentHHMM = `${currentHH}:${currentMM}`;
  // JavaScript getDay(): 0=Sunday, 1=Monday ... 6=Saturday
  const currentDayOfWeek = now.getDay();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const minuteKey = `${dateStr} ${currentHHMM}`;

  for (const task of tasks) {
    const dedupKey = `${task.id}:${minuteKey}`;

    // Skip if already executed this minute
    if (schedulerExecutedSet.has(dedupKey)) continue;

    // Check if scheduled time matches current HH:MM
    if (task.schedule_time !== currentHHMM) continue;

    // Check if today's day of week is in schedule_days
    let scheduleDays;
    try {
      scheduleDays = JSON.parse(task.schedule_days);
    } catch {
      console.error(`[Scheduler] Invalid schedule_days JSON for task ${task.id}, skipping`);
      continue;
    }
    if (!Array.isArray(scheduleDays) || !scheduleDays.includes(currentDayOfWeek)) continue;

    // Parse profile IDs and config
    let profileIds, config;
    try {
      profileIds = JSON.parse(task.profile_ids);
      config = JSON.parse(task.config);
    } catch {
      console.error(`[Scheduler] Invalid profile_ids or config JSON in task ${task.id}, skipping`);
      continue;
    }

    if (!Array.isArray(profileIds) || profileIds.length === 0) {
      console.warn(`[Scheduler] Task "${task.name}" (${task.id}) has no profile_ids, skipping`);
      continue;
    }

    const automationFn = automationMap[task.action];
    if (!automationFn) {
      console.error(`[Scheduler] Unknown action "${task.action}" for task "${task.name}", skipping`);
      continue;
    }

    // Mark as executed BEFORE running to prevent re-entry on the same minute
    schedulerExecutedSet.add(dedupKey);

    console.log(`[Scheduler] Executing task "${task.name}" (action: ${task.action}) for ${profileIds.length} profile(s) at ${currentHHMM}`);

    // Execute the automation for each profile that has an active browser
    const activeBrowsers = getActiveBrowsers();
    for (const profileId of profileIds) {
      if (!activeBrowsers.has(profileId)) {
        console.warn(`[Scheduler] Browser not active for profile ${profileId}, skipping in task "${task.name}"`);
        if (mainWindow) {
          mainWindow.webContents.send('automation:event', {
            profileId,
            event: 'error',
            data: { message: `[Scheduler] Tarea "${task.name}" omitida: navegador no activo` },
          });
        }
        continue;
      }

      automationFn(profileId, config)
        .then((result) => {
          if (result && result.error) {
            console.error(`[Scheduler] Task "${task.name}" returned error for profile ${profileId}: ${result.error}`);
          } else {
            console.log(`[Scheduler] Task "${task.name}" completed successfully for profile ${profileId}`);
          }
        })
        .catch((err) => {
          console.error(`[Scheduler] Task "${task.name}" threw error for profile ${profileId}:`, err.message);
        });
    }

    // Update last_run timestamp in the database
    db.prepare("UPDATE scheduled_tasks SET last_run = datetime('now') WHERE id = ?").run(task.id);

    // Notify renderer that a scheduled task was executed
    if (mainWindow) {
      mainWindow.webContents.send('scheduler:executed', {
        taskId: task.id,
        taskName: task.name,
        action: task.action,
        time: minuteKey,
      });
    }
  }

  // Cleanup old dedup keys: remove entries that don't belong to the current minute
  for (const key of schedulerExecutedSet) {
    if (!key.endsWith(minuteKey)) {
      schedulerExecutedSet.delete(key);
    }
  }
}

function startSchedulerExecutor() {
  console.log('[Scheduler] Background task executor started (60s check interval)');

  // Run the check every 60 seconds
  schedulerInterval = setInterval(() => {
    try {
      executeScheduledTasks();
    } catch (err) {
      console.error('[Scheduler] Unhandled error in executor loop:', err.message);
    }
  }, 60 * 1000);

  // Run an initial check 5 seconds after startup to catch tasks due right now
  setTimeout(() => {
    try {
      executeScheduledTasks();
    } catch (err) {
      console.error('[Scheduler] Error in initial check:', err.message);
    }
  }, 5000);
}

function stopSchedulerExecutor() {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    console.log('[Scheduler] Background task executor stopped');
  }
}

// ─── Window & App Lifecycle ─────────────────────────────────────────

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    title: 'TrustFace Desktop',
    backgroundColor: '#f3f5f6',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Dev mode: Vite server | Prod: built files
  if (process.env.NODE_ENV !== 'production' && !app.isPackaged) {
    mainWindow.loadURL('http://localhost:5176');
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, 'dist', 'index.html'));
  }
}

app.whenReady().then(() => {
  // En desarrollo (sin empaquetar) macOS muestra el icono de Electron; usar el de TrustFace
  if (process.platform === 'darwin' && app.dock && !app.isPackaged) {
    try { app.dock.setIcon(path.join(__dirname, 'assets', 'icon.icns')); } catch {}
  }
  initDatabase();

  // Load CapSolver API key from DB
  const db = getDb();
  const capRow = db.prepare("SELECT value FROM settings WHERE key = 'capsolver_api_key'").get();
  if (capRow && capRow.value) {
    setCapsolverKey(capRow.value);
    console.log('[CapSolver] API key loaded from settings');
  }
  const provRow = db.prepare("SELECT value FROM settings WHERE key = 'captcha_provider'").get();
  if (provRow && provRow.value) {
    setCaptchaProvider(provRow.value);
    console.log('[Captcha] Provider loaded from settings:', provRow.value);
  }

  createWindow();

  // Progreso de descarga de Chrome for Testing → renderer
  setCftProgressCallback((data) => {
    if (mainWindow) mainWindow.webContents.send('cft:progress', data);
  });

  // Start Warm-up Background Executor
  startWarmupExecutor(getDb, (profileId, event, data) => {
    if (mainWindow) {
      mainWindow.webContents.send('automation:event', { profileId, event, data });
    }
  });

  // App version
  ipcMain.handle('app:version', () => app.getVersion());

  // Auto-Updater
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.forceDevUpdateConfig = false;
  autoUpdater.on('update-available', (info) => {
    console.log(`[Updater] Update available: v${info.version}`);
    if (mainWindow) mainWindow.webContents.send('updater:update-available', { version: info.version });
  });
  autoUpdater.on('download-progress', (progress) => {
    console.log(`[Updater] Download: ${Math.round(progress.percent)}%`);
    if (mainWindow) mainWindow.webContents.send('updater:download-progress', { percent: progress.percent });
  });
  autoUpdater.on('update-downloaded', (info) => {
    console.log(`[Updater] Downloaded v${info.version} — ready to install`);
    console.log(`[Updater] App path: ${app.getAppPath()}`);
    console.log(`[Updater] App location: ${app.getPath('exe')}`);
    if (mainWindow) mainWindow.webContents.send('updater:update-downloaded', { version: info.version });
  });
  autoUpdater.on('error', (err) => {
    console.error(`[Updater] Error: ${err.message}`);
    console.error(`[Updater] Stack: ${err.stack}`);
    if (mainWindow) mainWindow.webContents.send('updater:error', { error: err.message });
  });
  async function safeCheckUpdates(reason) {
    try {
      const r = await autoUpdater.checkForUpdates();
      console.log(`[Updater] check (${reason}): currentVersion=${app.getVersion()} latest=${r?.updateInfo?.version}`);
      return r;
    } catch (e) {
      console.error(`[Updater] check (${reason}) FAILED:`, e.message);
      if (mainWindow) mainWindow.webContents.send('updater:error', { error: e.message });
      return null;
    }
  }
  // Chequeo directo via GitHub API — NO depende de la firma de la app.
  // electron-updater falla en Mac sin firmar, por lo que las versiones viejas
  // nunca se enteraban de una nueva. Esto garantiza que SIEMPRE vean el aviso.
  function cmpVersions(a, b) {
    const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) > (pb[i] || 0)) return 1;
      if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
  }
  async function checkGithubLatest(reason) {
    try {
      const res = await fetch('https://api.github.com/repos/danteod99/trustface-releases/releases/latest', {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TrustFace-Desktop' },
      });
      if (!res.ok) return;
      const data = await res.json();
      const latest = (data.tag_name || '').replace(/^v/, '');
      const current = app.getVersion();
      console.log(`[Updater] github check (${reason}): current=${current} latest=${latest}`);
      if (latest && cmpVersions(latest, current) > 0 && mainWindow) {
        mainWindow.webContents.send('updater:update-available', { version: latest });
      }
    } catch (e) {
      console.error(`[Updater] github check (${reason}) failed:`, e.message);
    }
  }
  if (app.isPackaged) {
    setTimeout(() => { safeCheckUpdates('startup'); checkGithubLatest('startup'); }, 3000);
    setInterval(() => { safeCheckUpdates('periodic-30min'); checkGithubLatest('periodic-30min'); }, 30 * 60 * 1000);
  }
  ipcMain.handle('updater:check', async () => { try { const r = await autoUpdater.checkForUpdates(); return { success: true, updateInfo: r?.updateInfo, currentVersion: app.getVersion() }; } catch (e) { return { success: false, error: e.message }; } });
  ipcMain.handle('updater:download', async () => { try { await autoUpdater.downloadUpdate(); return { success: true }; } catch (e) { return { success: false, error: e.message }; } });
  ipcMain.handle('updater:open-release', async () => {
    // Obtener la ultima version via GitHub API (no depende de la firma).
    let version = app.getVersion();
    try {
      const res = await fetch('https://api.github.com/repos/danteod99/trustface-releases/releases/latest', {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TrustFace-Desktop' },
      });
      if (res.ok) { const d = await res.json(); version = (d.tag_name || '').replace(/^v/, '') || version; }
    } catch { /* usa la version actual como respaldo */ }
    try {
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const file = process.platform === 'darwin'
        ? `TrustFace-Desktop-${version}-${arch}.dmg`
        : `TrustFace-Desktop-Setup-${version}.exe`;
      const url = `https://github.com/danteod99/trustface-releases/releases/download/v${version}/${file}`;
      await shell.openExternal(url);
      return { success: true, url };
    } catch (e) {
      const fallback = `https://github.com/danteod99/trustface-releases/releases/latest`;
      await shell.openExternal(fallback);
      return { success: false, error: e.message, fallback };
    }
  });
  ipcMain.handle('updater:install', () => {
    console.log('[Updater] Installing update — closing all windows and browsers...');
    setImmediate(async () => {
      // Close all active browsers first to avoid orphan processes
      try {
        const activeBrowsers = getActiveBrowsers();
        for (const [id] of activeBrowsers) {
          await closeBrowser(id).catch(() => {});
        }
        console.log('[Updater] All browsers closed');
      } catch {}

      app.removeAllListeners('window-all-closed');
      app.removeAllListeners('before-quit');
      const windows = BrowserWindow.getAllWindows();
      windows.forEach((w) => {
        w.removeAllListeners('close');
        w.destroy();
      });

      console.log('[Updater] Calling quitAndInstall...');
      // isSilent=false so it shows the installer, isForceRunAfter=true to relaunch
      autoUpdater.quitAndInstall(false, true);
    });
  });

  // Start the background scheduler executor
  startSchedulerExecutor();

  // Forward scraper events to renderer
  onScraperEvent((profileId, event, data) => {
    if (mainWindow) {
      mainWindow.webContents.send('automation:event', { profileId, event, data });
    }
  });

  // Forward automation events to renderer
  onAutomationEvent((profileId, event, data) => {
    if (mainWindow) {
      mainWindow.webContents.send('automation:event', { profileId, event, data });
    }
  });

  // When Instagram login fails, update status, close browser, and notify
  onLoginFail((profileId, errorMsg) => {
    const db = getDb();
    db.prepare("UPDATE profiles SET status = 'stopped' WHERE id = ?").run(profileId);
    // Determine account_status from error message
    let accStatus = 'error';
    if (errorMsg.includes('inhabilitada') || errorMsg.includes('suspendida')) accStatus = 'banned';
    else if (errorMsg.includes('facial')) accStatus = 'facial_verify';
    else if (errorMsg.includes('Verificacion por email')) accStatus = 'email_verify';
    else if (errorMsg.includes('seguridad') || errorMsg.includes('Verificacion')) accStatus = 'challenge';
    else if (errorMsg.includes('incorrecta') || errorMsg.includes('Credenciales')) accStatus = 'wrong_password';
    db.prepare("UPDATE profiles SET account_status = ?, account_status_msg = ? WHERE id = ?").run(accStatus, errorMsg, profileId);
    // Close the browser automatically on login failure
    closeBrowser(profileId).catch(() => {});
    console.log(`[Login] Cuenta ${profileId} marcada como ${accStatus}. Navegador cerrado.`);
    if (mainWindow) {
      mainWindow.webContents.send('fb:login-fail', { profileId, error: errorMsg, status: accStatus });
    }
  });

  // When Instagram login succeeds, mark profile as logged in
  onLoginSuccess((profileId) => {
    const db = getDb();
    db.prepare('UPDATE profiles SET fb_logged_in = 1, account_status = ?, account_status_msg = ? WHERE id = ?').run('active', 'Cuenta activa', profileId);
    // Notify renderer
    if (mainWindow) {
      mainWindow.webContents.send('fb:login-success', profileId);
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Stop background executors before closing
  stopSchedulerExecutor();
  stopWarmupExecutor();
  stopTierRevalidation();
  cancelGoogleOAuth().catch(() => {});
  // Close all open browsers on exit
  const active = getActiveBrowsers();
  for (const [profileId] of active) {
    closeBrowser(profileId).catch(() => {});
  }
  if (process.platform !== 'darwin') app.quit();
});

// ─── IPC: Authentication ──────────────────────────────────────────

ipcMain.handle('auth:login', async (_, email, password) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) return { error: error.message };

    const user = data.user;
    const session = data.session;
    saveSession({ access_token: session.access_token, refresh_token: session.refresh_token, user });

    // Register device (non-blocking)
    try {
      const fingerprint = getDeviceFingerprint();
      const deviceName = getDeviceName();
      await registerDevice(supabase, user.id, fingerprint, deviceName);
    } catch (e) {
      console.warn('[Auth] Device registration failed (non-blocking):', e.message);
    }

    // Get tier (non-blocking)
    let tier = 'free';
    const db = getDb();
    try {
      tier = await getCurrentTier(supabase, user.id);
      saveTierCache(db, user.id, tier, null);
    } catch (e) {
      console.warn('[Auth] Tier check failed, defaulting to free:', e.message);
    }
    currentUser = user;
    cachedTier = tier;

    // Start revalidation
    startTierRevalidation();

    return { user: { id: user.id, email: user.email }, tier };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auth:google', async () => {
  try {
    const { SUPABASE_URL } = require('./src/auth/supabase');
    const supabase = getSupabase();

    const oauthResult = await startGoogleOAuth({
      supabaseUrl: SUPABASE_URL,
      supabase,
      openExternal: (url) => shell.openExternal(url),
    });

    if (oauthResult.error) {
      return { error: oauthResult.error };
    }

    const { user, session } = oauthResult;
    saveSession({
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      user,
    });

    // Register device (non-blocking)
    try {
      const fingerprint = getDeviceFingerprint();
      const deviceName = getDeviceName();
      await registerDevice(supabase, user.id, fingerprint, deviceName);
    } catch (e) {
      console.warn('[Auth] Device registration failed (non-blocking):', e.message);
    }

    // Get tier (non-blocking)
    let tier = 'free';
    const db = getDb();
    try {
      tier = await getCurrentTier(supabase, user.id);
      saveTierCache(db, user.id, tier, null);
    } catch (e) {
      console.warn('[Auth] Tier check failed, defaulting to free:', e.message);
    }

    currentUser = user;
    cachedTier = tier;
    startTierRevalidation();

    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      if (process.platform === 'darwin') app.focus({ steal: true });
      mainWindow.webContents.send('auth:state-change', { user: { id: user.id, email: user.email }, tier });
    }

    return { user: { id: user.id, email: user.email }, tier };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auth:google-cancel', async () => {
  await cancelGoogleOAuth();
  return { ok: true };
});

ipcMain.handle('auth:register', async (_, email, password) => {
  try {
    // Use server endpoint to create user with auto-confirmed email
    const res = await fetch('https://www.trustmind.online/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const result = await res.json();
    if (!res.ok || result.error) return { error: result.error || 'Error al registrar' };

    // Auto-login after successful registration
    const supabase = getSupabase();
    const { data: loginData, error: loginError } = await supabase.auth.signInWithPassword({ email, password });
    if (loginError) return { success: true, message: 'Cuenta creada. Inicia sesión.' };

    if (loginData.session) {
      saveSession(loginData.session);
      currentUser = loginData.user;
      const fingerprint = await getDeviceFingerprint();
      const deviceName = getDeviceName();
      await registerDevice(supabase, loginData.user.id, fingerprint, deviceName);
    }

    return { success: true, autoLogin: true, user: loginData.user, tier: 'free' };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auth:reset-password', async (_, email, newPassword) => {
  try {
    if (newPassword) {
      // Direct password reset via admin API (no email needed)
      const { createClient } = require('@supabase/supabase-js');
      const SUPABASE_URL = 'https://jlxaubqvgjahcsnotvih.supabase.co';
      const SERVICE_ROLE_KEY = process.env.SERVICE_ROLE_KEY || '';
      const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      // Find user by email
      const { data: users, error: listError } = await admin.auth.admin.listUsers();
      if (listError) return { error: listError.message };
      const user = users.users.find(u => u.email === email);
      if (!user) return { error: 'No existe una cuenta con este correo.' };

      // Update password directly
      const { error: updateError } = await admin.auth.admin.updateUserById(user.id, { password: newPassword });
      if (updateError) return { error: updateError.message };

      return { success: true, passwordChanged: true };
    } else {
      // Just verify the email exists
      const { createClient } = require('@supabase/supabase-js');
      const SUPABASE_URL = 'https://jlxaubqvgjahcsnotvih.supabase.co';
      const SERVICE_ROLE_KEY = process.env.SERVICE_ROLE_KEY || '';
      const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { data: users } = await admin.auth.admin.listUsers();
      const user = users?.users?.find(u => u.email === email);
      if (!user) return { error: 'No existe una cuenta con este correo.' };
      return { success: true, emailExists: true };
    }
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auth:logout', async () => {
  try {
    const supabase = getSupabase();
    await supabase.auth.signOut();
    clearSession();
    currentUser = null;
    cachedTier = 'free';
    stopTierRevalidation();
    if (mainWindow) mainWindow.webContents.send('auth:state-change', { user: null, tier: 'free' });
    return { success: true };
  } catch (err) {
    return { error: err.message };
  }
});

// Guardar en disco cada sesion renovada. El cliente Supabase renueva el token
// solo (autoRefreshToken) y Supabase rota el refresh token: si no guardamos el
// nuevo, al reabrir la app el guardado ya fue usado ("Already Used") y la app
// quedaba en modo offline (sin saldo ni datos del servidor).
let authPersistenceReady = false;
function ensureAuthPersistence() {
  if (authPersistenceReady) return;
  authPersistenceReady = true;
  try {
    getSupabase().auth.onAuthStateChange((event, session) => {
      if ((event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') && session?.refresh_token) {
        try {
          saveSession({ access_token: session.access_token, refresh_token: session.refresh_token, user: session.user });
        } catch (e) {
          console.warn('[Auth] No se pudo guardar la sesion renovada:', e.message);
        }
      }
    });
  } catch (e) {
    console.warn('[Auth] No se pudo activar el guardado de sesion:', e.message);
  }
}
ensureAuthPersistence();

ipcMain.handle('auth:session', async () => {
  try {
    const session = loadSession();
    if (!session) return null;

    const supabase = getSupabase();
    const { data, error } = await supabase.auth.setSession({
      access_token: session.access_token,
      refresh_token: session.refresh_token,
    });

    if (error) {
      console.log(`[Auth] No se pudo restaurar la sesion: ${error.message}`);
      // Sesion invalida (no es falta de internet): pedir login de nuevo
      if (/refresh token|invalid|expired|not found/i.test(error.message || '') && !/fetch|network|timeout/i.test(error.message || '')) {
        clearSession();
        return null;
      }
      // Try offline mode
      const db = getDb();
      const cached = loadTierCache(db, session.user?.id);
      if (cached) {
        currentUser = session.user;
        cachedTier = cached.tier;
        return { user: { id: session.user.id, email: session.user.email }, tier: cached.tier, offline: true };
      }
      clearSession();
      return null;
    }

    const user = data.user;
    saveSession({ access_token: data.session.access_token, refresh_token: data.session.refresh_token, user });

    const db = getDb();
    const tier = await getCurrentTier(supabase, user.id);
    saveTierCache(db, user.id, tier, null);
    currentUser = user;
    cachedTier = tier;
    startTierRevalidation();

    return { user: { id: user.id, email: user.email }, tier };
  } catch (err) {
    // Offline fallback
    const session = loadSession();
    if (session?.user) {
      try {
        const db = getDb();
        const cached = loadTierCache(db, session.user.id);
        if (cached) {
          currentUser = session.user;
          cachedTier = cached.tier;
          return { user: { id: session.user.id, email: session.user.email }, tier: cached.tier, offline: true };
        }
      } catch {}
    }
    return null;
  }
});

ipcMain.handle('auth:refresh', async () => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase.auth.refreshSession();
    if (error) return { error: error.message };
    if (data.session) {
      saveSession({ access_token: data.session.access_token, refresh_token: data.session.refresh_token, user: data.user });
      currentUser = data.user;
      return { user: { id: data.user.id, email: data.user.email }, tier: cachedTier };
    }
    return { error: 'No session to refresh' };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auth:get-tier', () => {
  return cachedTier;
});

function startTierRevalidation() {
  stopTierRevalidation();
  tierRevalidationInterval = setInterval(async () => {
    if (!currentUser) return;
    try {
      const supabase = getSupabase();
      const tier = await getCurrentTier(supabase, currentUser.id);
      const db = getDb();
      saveTierCache(db, currentUser.id, tier, null);
      if (tier !== cachedTier) {
        cachedTier = tier;
        if (mainWindow) mainWindow.webContents.send('auth:state-change', { user: { id: currentUser.id, email: currentUser.email }, tier });
      }
    } catch {}
  }, 30 * 60 * 1000); // Every 30 minutes
}

function stopTierRevalidation() {
  if (tierRevalidationInterval) {
    clearInterval(tierRevalidationInterval);
    tierRevalidationInterval = null;
  }
}

// ─── IPC: Payments ─────────────────────────────────────────────────

ipcMain.handle('payment:create-order', async (_, plan) => {
  if (!currentUser) return { error: 'No autenticado' };
  try {
    const { createPaymentOrder } = require('./src/payments/nowpayments');
    return await createPaymentOrder(currentUser.id, plan);
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('payment:check-status', async (_, orderId) => {
  if (!currentUser) return { error: 'No autenticado' };
  try {
    const { checkPaymentStatus } = require('./src/payments/nowpayments');
    const result = await checkPaymentStatus(orderId);
    // If payment confirmed, update tier
    if (result.status === 'finished' || result.status === 'confirmed') {
      cachedTier = 'pro';
      const db = getDb();
      saveTierCache(db, currentUser.id, 'pro', null);
      if (mainWindow) mainWindow.webContents.send('auth:state-change', { user: { id: currentUser.id, email: currentUser.email }, tier: 'pro' });
    }
    return result;
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('payment:history', async () => {
  if (!currentUser) return { error: 'No autenticado' };
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase.from('tm_payment_orders').select('*').eq('user_id', currentUser.id).order('created_at', { ascending: false });
    if (error) return { error: error.message };
    return data || [];
  } catch (err) {
    return { error: err.message };
  }
});

// Saldo SMM del user (smm_balances)
ipcMain.handle('user:get-balance', async () => {
  if (!currentUser) return { balance: 0 };
  const supabase = getSupabase();
  // 1) Vía servidor de la web: smm_balances está cerrada por RLS para lectura
  //    directa desde la app (auditoría de seguridad 2026-10-09).
  try {
    let accessToken = null;
    try {
      const { data } = await supabase.auth.getSession();
      accessToken = data?.session?.access_token || null;
    } catch { /* noop */ }
    if (!accessToken) accessToken = loadSession()?.access_token || null;
    if (accessToken) {
      const res = await fetch('https://www.trustmind.online/api/desktop/balance', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data?.balance === 'number') return { balance: data.balance };
      } else {
        console.log(`[Saldo] API respondio ${res.status}`);
      }
    }
  } catch (err) {
    console.log(`[Saldo] Error API: ${err.message}`);
  }
  // 2) Respaldo: lectura directa (por si la API no esta disponible)
  try {
    const { data, error } = await supabase
      .from('smm_balances')
      .select('balance')
      .eq('user_id', currentUser.id)
      .maybeSingle();
    if (error) {
      console.log(`[Saldo] Error: ${error.message}`);
      return { balance: 0 };
    }
    return { balance: Number(data?.balance || 0) };
  } catch (err) {
    return { balance: 0, error: err.message };
  }
});

// ─── Sistema de créditos por acción ─────────────────────────────────
// Cada acción FB (like, comment, dm, marketplace post, etc.) descuenta
// del saldo SMM vía /api/desktop/charge. Si insuficiente, emite evento.

const TRUSTMIND_API = 'https://www.trustmind.online';

async function chargeUserAction(action, count) {
  // Modelo sin creditos: las acciones ya no se cobran por saldo.
  // El acceso se controla por tier (free/pro). Pro se activa por WhatsApp.
  return { success: true, skipped: true };
  // eslint-disable-next-line no-unreachable
  if (!currentUser || !count || count < 1) return { skipped: true };
  try {
    const session = loadSession();
    const accessToken = session?.access_token;
    if (!accessToken) return { error: 'no_session' };

    const res = await fetch(`${TRUSTMIND_API}/api/desktop/charge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ action, count, app: 'trustface' }),
    });
    const data = await res.json();

    if (res.status === 402) {
      mainWindow?.webContents.send('balance:insufficient', data);
      return { insufficient: true, ...data };
    }
    if (!res.ok) {
      console.log(`[Charge] HTTP ${res.status}: ${data.error || 'unknown'}`);
      return { error: data.error || 'charge_failed' };
    }
    mainWindow?.webContents.send('balance:updated', { balance: data.newBalance });
    return { success: true, ...data };
  } catch (err) {
    console.log(`[Charge] Error: ${err.message}`);
    return { error: err.message };
  }
}

ipcMain.handle('desktop:charge', async (_, action, count) => {
  return chargeUserAction(action, count);
});

// ─── IPC: Profile CRUD ─────────────────────────────────────────────

// Sensitive profile fields that must be encrypted at rest
const PROFILE_SENSITIVE = ['fb_pass', 'fb_2fa_secret', 'fb_email_pass', 'proxy_pass'];

function encryptProfile(profile) {
  const enc = { ...profile };
  for (const f of PROFILE_SENSITIVE) { if (enc[f]) enc[f] = encryptField(enc[f]); }
  return enc;
}

function decryptProfile(profile) {
  if (!profile) return profile;
  const dec = { ...profile };
  for (const f of PROFILE_SENSITIVE) { if (dec[f]) dec[f] = decryptField(dec[f]) || dec[f]; }
  return dec;
}

ipcMain.handle('open-external', (_, url) => {
  if (typeof url === 'string' && url.startsWith('https://')) shell.openExternal(url);
});

ipcMain.handle('dialog:select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Selecciona la carpeta de fotos',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('dialog:select-files', async (_, opts = {}) => {
  const properties = ['openFile'];
  if (opts.multiple) properties.push('multiSelections');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: opts.multiple ? 'Selecciona los archivos' : 'Selecciona el archivo',
    properties,
    filters: [
      { name: 'Imagenes y videos', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'mov', 'avi', 'mkv', 'webm'] },
      { name: 'Todos los archivos', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths.length) return [];
  return result.filePaths;
});

ipcMain.handle('profiles:list', () => {
  const db = getDb();
  return db.prepare('SELECT * FROM profiles ORDER BY created_at DESC').all().map(decryptProfile);
});

ipcMain.handle('profiles:create', (_, profile) => {
  if (cachedTier !== 'pro') {
    const db = getDb();
    if (countProfilesAndBrowsers(db) >= FREE_PROFILE_LIMIT) return { error: 'PROFILE_LIMIT', limit: FREE_PROFILE_LIMIT };
  }
  const db = getDb();
  const id = require('uuid').v4();
  const stmt = db.prepare(`
    INSERT INTO profiles (id, name, fb_user, fb_pass, fb_2fa_secret, fb_email, fb_email_pass, proxy_type, proxy_host, proxy_port, proxy_user, proxy_pass, user_agent, timezone, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const enc = encryptProfile({
    fb_pass: profile.fb_pass || '',
    fb_2fa_secret: profile.fb_2fa_secret || '',
    fb_email_pass: profile.fb_email_pass || '',
    proxy_pass: profile.proxy_pass || '',
  });
  stmt.run(
    id,
    profile.name,
    profile.fb_user || '',
    enc.fb_pass,
    enc.fb_2fa_secret,
    profile.fb_email || '',
    enc.fb_email_pass,
    profile.proxy_type || 'http',
    profile.proxy_host || '',
    profile.proxy_port || '',
    profile.proxy_user || '',
    enc.proxy_pass,
    profile.user_agent || '',
    profile.timezone || 'America/Lima',
    profile.notes || ''
  );
  return decryptProfile(db.prepare('SELECT * FROM profiles WHERE id = ?').get(id));
});

ipcMain.handle('profiles:update', (_, id, updates) => {
  const db = getDb();
  const ALLOWED = new Set(['name', 'fb_user', 'fb_pass', 'fb_2fa_secret', 'fb_email', 'fb_email_pass', 'proxy_type', 'proxy_host', 'proxy_port', 'proxy_user', 'proxy_pass', 'user_agent', 'timezone', 'notes', 'status', 'fb_logged_in', 'account_status', 'account_status_msg']);
  const safe = {};
  for (const [k, v] of Object.entries(updates)) {
    if (ALLOWED.has(k)) safe[k] = v;
  }
  if (Object.keys(safe).length === 0) return { error: 'No valid fields' };
  // Encrypt sensitive fields before saving
  for (const f of PROFILE_SENSITIVE) {
    if (safe[f] !== undefined && safe[f]) safe[f] = encryptField(safe[f]);
  }
  const fields = Object.keys(safe).map((k) => `${k} = ?`).join(', ');
  const values = Object.values(safe);
  db.prepare(`UPDATE profiles SET ${fields}, updated_at = datetime('now') WHERE id = ?`).run(...values, id);
  return decryptProfile(db.prepare('SELECT * FROM profiles WHERE id = ?').get(id));
});

ipcMain.handle('profiles:delete', (_, id) => {
  const db = getDb();
  db.prepare('DELETE FROM profiles WHERE id = ?').run(id);
  return { success: true };
});

// ─── IPC: Browser Management ───────────────────────────────────────

ipcMain.handle('browser:launch', async (_, profileId) => {
  try {
    const db = getDb();
    const profile = decryptProfile(db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId));
    if (!profile) return { success: false, error: 'Perfil no encontrado' };

    console.log(`[Browser] Launching browser for ${profile.name || profileId}...`);
    await launchBrowser(profile);
    db.prepare("UPDATE profiles SET status = 'running' WHERE id = ?").run(profileId);
    console.log(`[Browser] Browser launched for ${profile.name || profileId}`);
    return { success: true, status: 'running' };
  } catch (err) {
    console.error(`[Browser] Launch error for ${profileId}:`, err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('browser:close', async (_, profileId) => {
  const db = getDb();
  try {
    await closeBrowser(profileId);
    db.prepare("UPDATE profiles SET status = 'stopped' WHERE id = ?").run(profileId);
    return { success: true, status: 'stopped' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('browser:status', () => {
  const active = getActiveBrowsers();
  const running = [];
  for (const [id] of active) {
    running.push(id);
  }
  return running;
});

ipcMain.handle('browser:login-status', async () => {
  const active = getActiveBrowsers();
  const results = [];
  for (const [id, entry] of active) {
    try {
      const page = entry.context?.pages()?.[0];
      if (!page) { results.push({ id, loggedIn: false }); continue; }
      const url = page.url();
      const isLoggedIn = url.includes('facebook.com') &&
        !url.includes('/login') &&
        !url.includes('checkpoint') &&
        !url.includes('two_factor') &&
        !url.includes('two_step');
      results.push({ id, loggedIn: isLoggedIn });
    } catch {
      results.push({ id, loggedIn: false });
    }
  }
  return results;
});

// ─── IPC: Navegadores sin cuenta (multinavegador antidetect) ──────
// Perfiles de navegador con proxy + huella propios, SIN cuenta ni auto-login.
// Viven en la tabla `browsers` para no mezclarse con automatizaciones.

// Plan gratis: cuentas + navegadores suman al mismo límite
function countProfilesAndBrowsers(db) {
  const p = db.prepare('SELECT COUNT(*) as c FROM profiles').get().c;
  const b = db.prepare('SELECT COUNT(*) as c FROM browsers').get().c;
  return p + b;
}

const BROWSER_FIELDS = ['name', 'start_url', 'device_type', 'device_model', 'proxy_type', 'proxy_host', 'proxy_port', 'proxy_user', 'proxy_pass', 'user_agent', 'timezone', 'notes'];

function decryptBrowser(row) {
  if (!row) return row;
  const dec = { ...row };
  if (dec.proxy_pass) dec.proxy_pass = decryptField(dec.proxy_pass) || dec.proxy_pass;
  return dec;
}

ipcMain.handle('browsers:device-options', () => require('./src/browser/devices').DEVICE_OPTIONS);

ipcMain.handle('browsers:list', () => {
  const db = getDb();
  return db.prepare('SELECT * FROM browsers ORDER BY created_at DESC').all().map(decryptBrowser);
});

ipcMain.handle('browsers:create', (_, data = {}) => {
  const db = getDb();
  if (cachedTier !== 'pro' && countProfilesAndBrowsers(db) >= FREE_PROFILE_LIMIT) {
    return { error: 'PROFILE_LIMIT', limit: FREE_PROFILE_LIMIT };
  }
  const name = String(data.name || '').trim();
  if (!name) return { error: 'El nombre es requerido' };
  const id = require('uuid').v4();
  db.prepare(`
    INSERT INTO browsers (id, name, start_url, device_type, device_model, proxy_type, proxy_host, proxy_port, proxy_user, proxy_pass, user_agent, timezone, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    name,
    String(data.start_url || '').trim(),
    data.device_type || 'windows',
    data.device_model || '',
    data.proxy_type || 'http',
    data.proxy_host || '',
    data.proxy_port || '',
    data.proxy_user || '',
    data.proxy_pass ? encryptField(data.proxy_pass) : '',
    data.user_agent || '',
    data.timezone || 'America/Lima',
    data.notes || ''
  );
  return decryptBrowser(db.prepare('SELECT * FROM browsers WHERE id = ?').get(id));
});

ipcMain.handle('browsers:update', (_, id, updates = {}) => {
  const db = getDb();
  const safe = {};
  for (const [k, v] of Object.entries(updates)) {
    if (BROWSER_FIELDS.includes(k)) safe[k] = v;
  }
  if (safe.name !== undefined && !String(safe.name).trim()) return { error: 'El nombre es requerido' };
  if (safe.proxy_pass) safe.proxy_pass = encryptField(safe.proxy_pass);
  if (Object.keys(safe).length === 0) return { error: 'No valid fields' };
  const fields = Object.keys(safe).map((k) => `${k} = ?`).join(', ');
  db.prepare(`UPDATE browsers SET ${fields}, updated_at = datetime('now') WHERE id = ?`).run(...Object.values(safe), id);
  return decryptBrowser(db.prepare('SELECT * FROM browsers WHERE id = ?').get(id));
});

ipcMain.handle('browsers:delete', async (_, id) => {
  const db = getDb();
  try { await closeBrowser(id); } catch { /* no estaba abierto */ }
  db.prepare('DELETE FROM browsers WHERE id = ?').run(id);
  try {
    fs.rmSync(path.join(app.getPath('userData'), 'browser-profiles', id), { recursive: true, force: true });
  } catch { /* noop */ }
  return { success: true };
});

ipcMain.handle('browsers:launch', async (_, id) => {
  try {
    const db = getDb();
    const row = decryptBrowser(db.prepare('SELECT * FROM browsers WHERE id = ?').get(id));
    if (!row) return { success: false, error: 'Navegador no encontrado' };
    console.log(`[Browser] Abriendo navegador sin cuenta ${row.name}...`);
    await launchBrowser({ ...row, kind: 'browser' });
    return { success: true, status: 'running' };
  } catch (err) {
    console.error(`[Browser] Error abriendo navegador ${id}:`, err.message);
    return { success: false, error: err.message };
  }
});

// ─── IPC: Proxy Import ─────────────────────────────────────────────

ipcMain.handle('proxies:import', (_, proxiesText) => {
  const lines = proxiesText.split('\n').filter((l) => l.trim());
  const parsed = [];

  for (const line of lines) {
    const trimmed = line.trim();
    // Formats: host:port, host:port:user:pass, type://host:port, type://user:pass@host:port
    let type = 'http';
    let host = '';
    let port = '';
    let user = '';
    let pass = '';

    if (trimmed.includes('://')) {
      const [proto, rest] = trimmed.split('://');
      type = proto.toLowerCase();
      if (rest.includes('@')) {
        const [auth, addr] = rest.split('@');
        [user, pass] = auth.split(':');
        [host, port] = addr.split(':');
      } else {
        [host, port] = rest.split(':');
      }
    } else {
      const parts = trimmed.split(':');
      if (parts.length === 2) {
        [host, port] = parts;
      } else if (parts.length === 4) {
        [host, port, user, pass] = parts;
      }
    }

    if (host && port) {
      parsed.push({ type, host, port, user: user || '', pass: pass || '' });
    }
  }

  return parsed;
});

// ─── IPC: Proxy Test ────────────────────────────────────────────────

ipcMain.handle('proxy:test', async (_, proxy) => {
  const net = require('net');
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const timeout = 5000;
    socket.setTimeout(timeout);
    socket.on('connect', () => {
      socket.destroy();
      resolve({ success: true, latency: Date.now() - start });
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve({ success: false, error: 'Timeout' });
    });
    socket.on('error', (err) => {
      resolve({ success: false, error: err.message });
    });
    const start = Date.now();
    socket.connect(parseInt(proxy.port), proxy.host);
  });
});

// ─── IPC: Automations ──────────────────────────────────────────────

ipcMain.handle('auto:like', async (_, profileId, config) => {
  try {
    const result = await autoLike(profileId, config);
    if (result.likesGiven > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'auto-like', config.targetUser || '', result.likesGiven);
    }
    return result;
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auto:follow', async (_, profileId, config) => {
  try {
    const result = await autoFollow(profileId, config);
    if (result.followed > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'auto-follow', config.targetUser || '', result.followed);
    }
    return result;
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auto:unfollow', async (_, profileId, config) => {
  try {
    const result = await autoUnfollow(profileId, config);
    if (result.unfollowed > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'auto-unfollow', '', result.unfollowed);
    }
    return result;
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auto:stories', async (_, profileId, config) => {
  try {
    const result = await autoViewStories(profileId, config);
    if (result.storiesViewed > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'auto-stories', config.targetUser || 'feed', result.storiesViewed);
    }
    return result;
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auto:visit', async (_, profileId, config) => {
  try {
    const result = await autoVisitProfiles(profileId, config);
    if (result.visited > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'auto-visit', '', result.visited);
    }
    return result;
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('auto:comment', async (_, profileId, config) => {
  try {
    requirePro(cachedTier, 'auto:comment');
    const result = await autoComment(profileId, config);
    if (result.commented > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'auto-comment', config.targetUser || '', result.commented);
    }
    return result;
  } catch (err) {
    return err.error ? err : { error: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('auto:like-hashtag', async (_, profileId, config) => {
  try {
    const result = await likeByHashtag(profileId, config);
    if (result.likesGiven > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'like-hashtag', config.hashtag || '', result.likesGiven);
    }
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:like-feed', async (_, profileId, config) => {
  try {
    const result = await likeFeed(profileId, config);
    if (result.likesGiven > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'like-feed', 'feed', result.likesGiven);
    }
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:like-explore', async (_, profileId, config) => {
  try {
    const result = await likeExplore(profileId, config);
    if (result.likesGiven > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'like-explore', 'explore', result.likesGiven);
    }
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:watch-reels', async (_, profileId, config) => {
  try {
    const result = await watchReels(profileId, config);
    if (result.watched > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'watch-reels', 'reels', result.watched);
    }
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:follow-hashtag', async (_, profileId, config) => {
  try {
    const result = await followByHashtag(profileId, config);
    if (result.followed > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'follow-hashtag', config.hashtag || '', result.followed);
    }
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:send-dm', async (_, profileId, config) => {
  try {
    requirePro(cachedTier, 'auto:send-dm');
    const result = await sendDM(profileId, config);
    if (result.sent > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'send-dm', '', result.sent);
    }
    return result;
  } catch (err) { return err.error ? err : { error: err.message || 'Error desconocido' }; }
});

ipcMain.handle('auto:upload-post', async (_, profileId, config) => {
  try { return await uploadPost(profileId, config); } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:edit-profile', async (_, profileId, config) => {
  try { return await editProfile(profileId, config); } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:buff-post', async (_, profileId, config) => {
  try { return await buffPost(profileId, config); } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:follow-suggestions', async (_, profileId, config) => {
  try {
    const result = await followSuggestions(profileId, config);
    if (result.followed > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'follow-suggestions', 'suggestions', result.followed);
    }
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:search-follow', async (_, profileId, config) => {
  try {
    const result = await searchAndFollow(profileId, config);
    if (result.followed > 0) {
      const db = getDb();
      db.prepare('INSERT INTO action_log (profile_id, action_type, target, count) VALUES (?, ?, ?, ?)').run(profileId, 'search-follow', config.keyword || '', result.followed);
    }
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('auto:extract-followers', async (_, profileId, config) => {
  try {
    requirePro(cachedTier, 'auto:extract-followers');
    const result = await extractFollowers(profileId, config);
    // Save to database
    if (result.followers && result.followers.length > 0) {
      const db = getDb();
      const profile = db.prepare('SELECT fb_user FROM profiles WHERE id = ?').get(profileId);
      const insertStmt = db.prepare(
        'INSERT OR IGNORE INTO extracted_followers (target_user, username, full_name, extracted_by) VALUES (?, ?, ?, ?)'
      );
      const insertMany = db.transaction((followers) => {
        for (const f of followers) {
          insertStmt.run(result.target, f.username, f.fullName || '', profile?.fb_user || '');
        }
      });
      insertMany(result.followers);
      // Save history
      db.prepare(
        'INSERT INTO extraction_history (target_user, count, extracted_by) VALUES (?, ?, ?)'
      ).run(result.target, result.followers.length, profile?.fb_user || '');
    }
    return result;
  } catch (err) {
    return err.error ? err : { error: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('auto:cancel', (_, profileId) => {
  return cancelAutomation(profileId);
});

ipcMain.handle('auto:status', () => {
  return getAllAutomationStatus();
});

// ─── IPC: Followers Data ───────────────────────────────────────────

ipcMain.handle('followers:list-targets', () => {
  const db = getDb();
  try { return db.prepare(`
    SELECT target_user, COUNT(*) as count, MAX(extracted_at) as last_extracted
    FROM extracted_followers
    GROUP BY target_user
    ORDER BY last_extracted DESC
  `).all();
} catch { return []; }
});

ipcMain.handle('followers:get', (_, targetUser) => {
  const db = getDb();
  try { return db.prepare(
    'SELECT * FROM extracted_followers WHERE target_user = ? ORDER BY extracted_at DESC'
  ).all(targetUser);
} catch { return []; }
});

ipcMain.handle('followers:history', () => {
  const db = getDb();
  return db.prepare(
    'SELECT * FROM extraction_history ORDER BY extracted_at DESC LIMIT 50'
  ).all();
});

ipcMain.handle('followers:export-csv', (_, targetUser) => {
  const db = getDb();
  const followers = db.prepare(
    'SELECT username, full_name, extracted_at FROM extracted_followers WHERE target_user = ? ORDER BY username'
  ).all(targetUser);
  const header = 'username,full_name,extracted_at';
  const rows = followers.map((f) => `${f.username},"${f.full_name}",${f.extracted_at}`);
  return [header, ...rows].join('\n');
});

ipcMain.handle('followers:delete', (_, targetUser) => {
  const db = getDb();
  db.prepare('DELETE FROM extracted_followers WHERE target_user = ?').run(targetUser);
  return { success: true };
});

// ─── IPC: Settings ─────────────────────────────────────────────────

ipcMain.handle('settings:get', (_, key) => {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : '';
});

ipcMain.handle('settings:set', (_, key, value) => {
  const db = getDb();
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);

  // If capsolver key changed, update the manager
  if (key === 'capsolver_api_key') {
    setCapsolverKey(value);
    console.log('[CapSolver] API key updated');
  }
  if (key === 'captcha_provider') {
    setCaptchaProvider(value);
    console.log('[Captcha] Provider updated:', value);
  }

  return { success: true };
});

ipcMain.handle('settings:getAll', () => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM settings').all();
  const result = {};
  for (const row of rows) {
    result[row.key] = row.value;
  }
  return result;
});

// ─── IPC: Dashboard Stats ──────────────────────────────────────────

ipcMain.handle('stats:actions', () => {
  const db = getDb();
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN action_type LIKE '%like%' THEN count ELSE 0 END), 0) as likes,
      COALESCE(SUM(CASE WHEN action_type LIKE '%follow' AND action_type NOT LIKE '%unfollow%' THEN count ELSE 0 END), 0) as follows,
      COALESCE(SUM(CASE WHEN action_type LIKE '%unfollow%' THEN count ELSE 0 END), 0) as unfollows,
      COALESCE(SUM(CASE WHEN action_type LIKE '%stories%' OR action_type LIKE '%reels%' THEN count ELSE 0 END), 0) as stories,
      COALESCE(SUM(CASE WHEN action_type LIKE '%comment%' THEN count ELSE 0 END), 0) as comments,
      COALESCE(SUM(CASE WHEN action_type LIKE '%dm%' THEN count ELSE 0 END), 0) as dms,
      COALESCE(SUM(CASE WHEN action_type LIKE '%visit%' THEN count ELSE 0 END), 0) as visits
    FROM action_log
  `).get();
  return row;
});

ipcMain.handle('stats:recent', (_, limit) => {
  const db = getDb();
  return db.prepare('SELECT * FROM action_log ORDER BY created_at DESC LIMIT ?').all(limit || 20);
});

ipcMain.handle('stats:daily', (_, days) => {
  const db = getDb();
  return db.prepare(`
    SELECT DATE(created_at) as date, SUM(count) as actions
    FROM action_log
    WHERE created_at >= datetime('now', '-' || ? || ' days')
    GROUP BY DATE(created_at)
    ORDER BY date ASC
  `).all(days || 7);
});

// ─── IPC: Scheduled Tasks ──────────────────────────────────────────

ipcMain.handle('scheduler:list', () => {
  const db = getDb();
  return db.prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC').all();
});

ipcMain.handle('scheduler:create', (_, task) => {
  try {
    requirePro(cachedTier, 'scheduler:create');
    const db = getDb();
    const id = require('uuid').v4();
    const scheduleTime = task.schedule?.time || task.schedule_time || '08:00';
    const scheduleDays = JSON.stringify(task.schedule?.days || (typeof task.schedule_days === 'string' ? JSON.parse(task.schedule_days) : task.schedule_days) || [1,2,3,4,5]);
    const profileIds = JSON.stringify(task.profile_ids || []);
    db.prepare(`
      INSERT INTO scheduled_tasks (id, name, action, config, schedule_time, schedule_days, profile_ids)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, task.name, task.action, JSON.stringify(task.config || {}), scheduleTime, scheduleDays, profileIds);
    return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id);
  } catch (err) {
    return err.error ? err : { error: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('scheduler:toggle', (_, id) => {
  const db = getDb();
  db.prepare('UPDATE scheduled_tasks SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END WHERE id = ?').run(id);
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id);
});

ipcMain.handle('scheduler:delete', (_, id) => {
  const db = getDb();
  db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
  return { success: true };
});

// ─── IPC: Account Health ───────────────────────────────────────────

ipcMain.handle('health:check', async (_, profileId) => {
  try {
    const result = await checkAccountHealth(profileId);
    const db = getDb();
    db.prepare(`INSERT OR REPLACE INTO account_health (profile_id, status, message, last_checked) VALUES (?, ?, ?, datetime('now'))`).run(profileId, result.status, result.message);
    return result;
  } catch (err) {
    return { status: 'error', message: err.message };
  }
});

ipcMain.handle('health:checkAll', async () => {
  const db = getDb();
  const profiles = db.prepare('SELECT id FROM profiles').all();
  const results = [];
  const active = getActiveBrowsers();
  for (const p of profiles) {
    if (active.has(p.id)) {
      const result = await checkAccountHealth(p.id);
      db.prepare(`INSERT OR REPLACE INTO account_health (profile_id, status, message, last_checked) VALUES (?, ?, ?, datetime('now'))`).run(p.id, result.status, result.message);
      results.push({ profileId: p.id, ...result });
    } else {
      results.push({ profileId: p.id, status: 'error', message: 'Navegador no abierto' });
    }
  }
  return results;
});

ipcMain.handle('health:getAll', () => {
  const db = getDb();
  return db.prepare('SELECT * FROM account_health').all();
});

// ─── IPC: Shadowban ────────────────────────────────────────────────

ipcMain.handle('shadowban:check', async (_, profileId) => {
  try {
    requirePro(cachedTier, 'shadowban:check');
    const db = getDb();

    // Auto-launch browser if not already open
    const active = getActiveBrowsers();
    if (!active.has(profileId)) {
      const profile = decryptProfile(db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId));
      if (!profile) return { shadowbanned: false, checks: {}, message: 'Perfil no encontrado' };
      console.log(`[Shadowban] Auto-launching browser for ${profile.name}...`);
      await launchBrowser(profile);
      db.prepare("UPDATE profiles SET status = 'running' WHERE id = ?").run(profileId);
      await new Promise(r => setTimeout(r, 5000));
    }

    const result = await checkShadowban(profileId);
    db.prepare(`INSERT OR REPLACE INTO account_health (profile_id, shadowban, shadowban_checks, last_checked) VALUES (?, ?, ?, datetime('now'))`)
      .run(profileId, result.shadowbanned ? 1 : 0, JSON.stringify(result.checks));
    return result;
  } catch (err) {
    return err.error ? err : { shadowbanned: false, checks: {}, message: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('shadowban:getAll', () => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM account_health').all();
  const result = {};
  for (const row of rows) {
    result[row.profile_id] = row;
  }
  return result;
});

// ─── IPC: Warm-up ──────────────────────────────────────────────────

ipcMain.handle('warmup:getAll', () => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM warmup_status').all();
  const result = {};
  for (const row of rows) {
    result[row.profile_id] = {
      ...row,
      started: !!(row.started_at || row.day > 0),
      completed: row.day > 14 || (row.day === 14 && !row.active),
      todayActions: {
        likes: row.today_likes || 0,
        friends: row.today_follows || 0,
        posts: row.today_stories || 0,
        groups: row.today_comments || 0,
      },
    };
  }
  return result;
});

ipcMain.handle('warmup:start', async (_, profileId) => {
  try {
    requirePro(cachedTier, 'warmup:start');
    const db = getDb();

    // Auto-launch browser if not already open
    const active = getActiveBrowsers();
    if (!active.has(profileId)) {
      const profile = decryptProfile(db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId));
      if (!profile) return { error: 'Perfil no encontrado' };
      console.log(`[Warmup] Auto-launching browser for ${profile.name}...`);
      await launchBrowser(profile);
      db.prepare("UPDATE profiles SET status = 'running' WHERE id = ?").run(profileId);
    }

    db.prepare(`INSERT OR REPLACE INTO warmup_status (profile_id, active, day, started_at) VALUES (?, 1, 1, datetime('now'))`).run(profileId);
    return { success: true };
  } catch (err) {
    return err.error ? err : { error: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('warmup:stop', (_, profileId) => {
  const db = getDb();
  db.prepare('UPDATE warmup_status SET active = 0 WHERE profile_id = ?').run(profileId);
  return { success: true };
});

ipcMain.handle('warmup:getStatus', (_, profileId) => {
  const db = getDb();
  return db.prepare('SELECT * FROM warmup_status WHERE profile_id = ?').get(profileId) || { active: 0, day: 0 };
});

// ─── IPC: Scrapers ─────────────────────────────────────────────────

ipcMain.handle('scrape:profiles', async (_, profileId, config) => {
  try {
    requirePro(cachedTier, 'scrape:profiles');
    const result = await scrapeProfiles(profileId, config);
    // Save results to DB
    const db = getDb();
    const stmt = db.prepare('INSERT OR IGNORE INTO scraped_data (target_user, data_type, value, scraped_by) VALUES (?, ?, ?, ?)');
    const profile = db.prepare('SELECT fb_user FROM profiles WHERE id = ?').get(profileId);
    for (const r of result.results) {
      if (r.error) continue;
      for (const email of (r.emails || [])) {
        stmt.run(r.username, 'email', email, profile?.fb_user || '');
      }
      for (const phone of (r.phones || [])) {
        stmt.run(r.username, 'phone', phone, profile?.fb_user || '');
      }
      if (r.bio) {
        stmt.run(r.username, 'bio', r.bio, profile?.fb_user || '');
      }
      if (r.externalLink) {
        stmt.run(r.username, 'link', r.externalLink, profile?.fb_user || '');
      }
    }
    return result;
  } catch (err) {
    return err.error ? err : { error: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('scrape:hashtag-emails', async (_, profileId, config) => {
  try {
    requirePro(cachedTier, 'scrape:hashtag-emails');
    const result = await scrapeHashtagEmails(profileId, config);
    const db = getDb();
    const stmt = db.prepare('INSERT OR IGNORE INTO scraped_data (target_user, data_type, value, scraped_by) VALUES (?, ?, ?, ?)');
    const profile = db.prepare('SELECT fb_user FROM profiles WHERE id = ?').get(profileId);
    for (const r of result.results) {
      for (const email of (r.emails || [])) {
        stmt.run(r.username, 'email', email, profile?.fb_user || '');
      }
      for (const phone of (r.phones || [])) {
        stmt.run(r.username, 'phone', phone, profile?.fb_user || '');
      }
    }
    return result;
  } catch (err) {
    return err.error ? err : { error: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('scrape:followers-data', async (_, profileId, config) => {
  try {
    requirePro(cachedTier, 'scrape:followers-data');
    const result = await scrapeFollowersData(profileId, config);
    const db = getDb();
    const stmt = db.prepare('INSERT OR IGNORE INTO scraped_data (target_user, data_type, value, scraped_by) VALUES (?, ?, ?, ?)');
    const profile = db.prepare('SELECT fb_user FROM profiles WHERE id = ?').get(profileId);
    for (const r of result.results) {
      for (const email of (r.emails || [])) {
        stmt.run(r.username, 'email', email, profile?.fb_user || '');
      }
      for (const phone of (r.phones || [])) {
        stmt.run(r.username, 'phone', phone, profile?.fb_user || '');
      }
    }
    return result;
  } catch (err) {
    return err.error ? err : { error: err.message || 'Error desconocido' };
  }
});

ipcMain.handle('scrape:getData', (_, dataType) => {
  const db = getDb();
  if (dataType) {
    return db.prepare('SELECT * FROM scraped_data WHERE data_type = ? ORDER BY scraped_at DESC').all(dataType);
  }
  return db.prepare('SELECT * FROM scraped_data ORDER BY scraped_at DESC').all();
});

ipcMain.handle('scrape:exportCsv', (_, dataType) => {
  const db = getDb();
  const data = db.prepare('SELECT target_user, data_type, value, scraped_at FROM scraped_data WHERE data_type = ? ORDER BY target_user').all(dataType);
  const header = 'username,type,value,date';
  const rows = data.map((d) => `${d.target_user},${d.data_type},"${d.value}",${d.scraped_at}`);
  return [header, ...rows].join('\n');
});

ipcMain.handle('scrape:delete', (_, dataType) => {
  const db = getDb();
  db.prepare('DELETE FROM scraped_data WHERE data_type = ?').run(dataType);
  return { success: true };
});

// ─── IPC: Anuncios (Ads Manager / Business Manager por navegador) ─────
// Solo lee y administra accesos con confirmacion explicita. Nunca crea ni activa anuncios.
const { createAdsService } = require('./src/browser/ads-service');
const adsCsv = require('./src/browser/ads-csv');
const adsParsers = require('./src/browser/ads-parsers');
let adsService = null;
function getAds() {
  if (!adsService) {
    adsService = createAdsService({
      getDb,
      getActiveBrowsers,
      launchBrowser: async (profile) => {
        const ctx = await launchBrowser(profile);
        try { getDb().prepare("UPDATE profiles SET status = 'running' WHERE id = ?").run(profile.id); } catch {}
        return ctx;
      },
      closeBrowser: async (id) => {
        await closeBrowser(id);
        try { getDb().prepare("UPDATE profiles SET status = 'stopped' WHERE id = ?").run(id); } catch {}
      },
      loadProfile: (id) => decryptProfile(getDb().prepare('SELECT * FROM profiles WHERE id = ?').get(id)),
      notify: (ev) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ads:event', ev); },
    });
  }
  return adsService;
}
// Envoltorio: exige plan Pro y convierte excepciones en { error } sin filtrar datos sensibles
function adsHandler(feature, fn) {
  return async (_, ...args) => {
    try {
      requirePro(cachedTier, feature);
      return await fn(...args);
    } catch (err) {
      if (err && err.code === 'PRO_REQUIRED') return { error: 'PRO_REQUIRED', feature };
      return { error: err && err.message ? err.message : 'Error desconocido' };
    }
  };
}
function adsProfileIds(ids) {
  const db = getDb();
  if (Array.isArray(ids) && ids.length) return ids;
  return db.prepare('SELECT id FROM profiles').all().map((r) => r.id);
}

ipcMain.handle('ads:list-accounts', adsHandler('ads:read', () => getAds().listAccounts()));
ipcMain.handle('ads:refresh-accounts', adsHandler('ads:read', (profileIds) => getAds().refreshAccounts(adsProfileIds(profileIds))));
ipcMain.handle('ads:list-metrics', adsHandler('ads:read', (rangeKey, level) => getAds().listMetrics(rangeKey, level)));
ipcMain.handle('ads:refresh-metrics', adsHandler('ads:read', (profileIds, rangeKeys, accountIds) => getAds().refreshMetrics(adsProfileIds(profileIds), rangeKeys, accountIds)));
ipcMain.handle('ads:daily-summary', adsHandler('ads:read', (days) => getAds().dailySummary(days || 30)));
ipcMain.handle('ads:list-businesses', adsHandler('ads:read', () => getAds().listBusinesses()));
ipcMain.handle('ads:refresh-businesses', adsHandler('ads:read', (profileIds) => getAds().refreshBusinesses(adsProfileIds(profileIds))));
ipcMain.handle('ads:open-sections', adsHandler('ads:read', () => Object.entries(require('./src/browser/ads-scraper').OPEN_SECTIONS).map(([key, v]) => ({ key, label: v.label }))));
ipcMain.handle('ads:open-browser', adsHandler('ads:read', (profileIds, section) => getAds().openBrowsers(Array.isArray(profileIds) ? profileIds : [], section)));
ipcMain.handle('ads:cancel', () => { if (adsService) adsService.cancel(); return true; });
ipcMain.handle('ads:is-running', () => (adsService ? adsService.isRunning() : false));
ipcMain.handle('ads:get-settings', adsHandler('ads:read', () => getAds().getSettings()));
ipcMain.handle('ads:set-settings', adsHandler('ads:read', (patch) => getAds().setSettings(patch)));
ipcMain.handle('ads:log', adsHandler('ads:read', (limit) => getDb().prepare("SELECT a.*, p.name AS profile_name FROM action_log a LEFT JOIN profiles p ON p.id = a.profile_id WHERE a.action_type LIKE 'ads-%' ORDER BY a.created_at DESC, a.id DESC LIMIT ?").all(Math.min(Number(limit) || 50, 500))));

// ESCRITURA en dos pasos: 1) prepare devuelve el resumen para que la UI pida confirmacion; 2) execute solo con el token.
ipcMain.handle('ads:assign-prepare', adsHandler('ads:manage-access', (req) => getAds().prepareAssign(req || {})));
ipcMain.handle('ads:assign-execute', adsHandler('ads:manage-access', (token) => getAds().executeAssign(token)));

ipcMain.handle('ads:export-csv', adsHandler('ads:read', async (kind, opts = {}) => {
  const ads = getAds();
  let columns; let rows; let name;
  if (kind === 'metrics') { columns = adsCsv.METRIC_COLUMNS; rows = ads.listMetrics(opts.rangeKey || 'today', opts.level || null); name = `anuncios-metricas-${opts.rangeKey || 'today'}`; }
  else if (kind === 'daily') { columns = adsCsv.DAILY_COLUMNS; rows = ads.dailySummary(opts.days || 30); name = 'anuncios-resumen-diario'; }
  else if (kind === 'accounts') { columns = adsCsv.ACCOUNT_COLUMNS; rows = ads.listAccounts(); name = 'anuncios-cuentas'; }
  else return { error: 'Tipo de exportacion no valido' };
  if (!rows.length) return { error: 'No hay datos para exportar. Actualiza primero.' };
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Exportar CSV',
    defaultPath: path.join(app.getPath('documents'), `${name}-${adsParsers.fmtDate(new Date())}.csv`),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  fs.writeFileSync(res.filePath, adsCsv.toCsv(columns, rows), 'utf8');
  return { path: res.filePath, rows: rows.length };
}));

// ─── IPC: Facebook Automations ────────────────────────────────────────

const fb = require('./src/browser/facebook-automations');

// Helper: close browser if automation detects expired session
async function handleMarketplaceResult(result, profileId) {
  if (result && result.closeBrowser) {
    console.log(`[Marketplace] Session expired for profile ${profileId} — closing browser`);
    closeBrowser(profileId).catch(() => {});
  }
  return result;
}

ipcMain.handle('fb:marketplace-create', async (_, profileId, listing) => {
  try {
    const entry = getActiveBrowsers().get(profileId);
    if (!entry?.context) return { error: 'Browser not running' };
    const page = entry.context.pages()[0];
    if (!page) return { error: 'No page available' };
    const result = await fb.marketplaceCreateListing(page, listing);
    if (result?.success || result?.listingUrl) await chargeUserAction('fb_marketplace_post', 1);
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:marketplace-repost', async (_, profileId, listingUrl, listingData) => {
  try {
    const entry = getActiveBrowsers().get(profileId);
    if (!entry?.context) return { error: 'Browser not running' };
    const page = entry.context.pages()[0];
    if (!page) return { error: 'No page available' };
    const result = await fb.marketplaceRepost(page, listingUrl, listingData);
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:marketplace-scrape', async (_, profileId, query, maxResults) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.scrapeMarketplace(_page, query, maxResults);
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:marketplace-deep-scrape', async (_, profileId, query, maxResults) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.deepScrapeMarketplace(_page, query, maxResults);
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:marketplace-autoreply', async (_, profileId, template) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.autoReplyMarketplace(_page, template);
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:marketplace-chatbot', async (_, profileId, instructions) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };

    // Build the AI generation function that chatbotMarketplace will call per conversation
    const generateResponse = async (prompt) => {
      return new Promise((resolve) => {
        const https = require('https');
        let resolvedKey = '';
        try {
          const db = getDb();
          const row = db.prepare("SELECT value FROM settings WHERE key = 'ai_api_key'").get();
          if (row) resolvedKey = row.value;
        } catch {}
        if (!resolvedKey) resolvedKey = process.env.ANTHROPIC_API_KEY || '';
        if (!resolvedKey) { resolve({ error: 'No hay API key configurado' }); return; }

        const body = JSON.stringify({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 150,
          messages: [{ role: 'user', content: prompt }],
        });
        const req = https.request({
          hostname: 'api.anthropic.com',
          path: '/v1/messages',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': resolvedKey,
            'anthropic-version': '2023-06-01',
            'Content-Length': Buffer.byteLength(body),
          },
        }, (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            try {
              const json = JSON.parse(data);
              resolve(json.content?.[0]?.text || '');
            } catch (err) {
              resolve({ error: err.message });
            }
          });
        });
        req.on('error', (err) => resolve({ error: err.message }));
        req.write(body);
        req.end();
      });
    };

    const result = await fb.chatbotMarketplace(_page, { instructions, generateResponse });
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:marketplace-contact', async (_, profileId, query, message, options) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.contactMarketplaceSellers(_page, query, message, options);
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:send-dm', async (_, profileId, recipient, message) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.sendMessage(_page, recipient, message);
    if (result?.sent || result?.success) await chargeUserAction('fb_dm', 1);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:mass-dm', async (_, profileId, recipients, templates, options) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.sendMassDM(_page, recipients, templates, options);
    const n = Number(result?.sent || 0);
    if (n > 0) await chargeUserAction('fb_dm', n);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:create-post', async (_, profileId, content, options) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    return await fb.createPost(_page, content, options);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:post-group', async (_, profileId, groupUrl, content) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.postToGroup(_page, groupUrl, content);
    if (result?.posted || result?.success) await chargeUserAction('fb_group_post', 1);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:like', async (_, profileId, targetUrl, maxLikes) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.likePosts(_page, targetUrl, maxLikes);
    const n = Number(result?.liked || result?.likesGiven || 0);
    if (n > 0) await chargeUserAction('fb_like', n);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:like-comment', async (_, profileId, postUrl, commentMatch) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.likeComment(_page, postUrl, commentMatch);
    if (Number(result?.liked || 0) > 0) await chargeUserAction('fb_like', 1);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:comment', async (_, profileId, targetUrl, comments, maxComments) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.commentOnPosts(_page, targetUrl, comments);
    const n = Number(result?.commented || 0);
    if (n > 0) await chargeUserAction('fb_comment', n);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:share', async (_, profileId, postUrl) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.sharePost(_page, postUrl);
    if (result?.shared || result?.success) await chargeUserAction('fb_share', 1);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:join-group', async (_, profileId, groupUrl) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.joinGroup(_page, groupUrl);
    if (result?.joined || result?.success) await chargeUserAction('fb_group_join', 1);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:add-friends', async (_, profileId, profileUrls, maxRequests) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const result = await fb.addFriends(_page, profileUrls, maxRequests);
    const n = Number(result?.requestsSent || result?.added || 0);
    if (n > 0) await chargeUserAction('fb_friend_request', n);
    return result;
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:scrape-group', async (_, profileId, groupUrl, maxMembers) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    return await fb.scrapeGroupMembers(_page, groupUrl, maxMembers);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:warmup', async (_, profileId, options) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    return await fb.warmupAccount(_page, options);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:edit-profile', async (_, profileId, options) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    return await fb.editProfileFull(_page, options);
  } catch (err) { return { error: err.message }; }
});

// ─── AI Text Generation ─────────────────────────────────────────────
ipcMain.handle('ai:generate-text', async (_, provider, apiKey, prompt) => {
  const https = require('https');

  // Use provided key, or fallback to env var, or settings.
  // Si el llamador NO manda key propia, usamos el PROVEEDOR y la key guardados en
  // Configuracion (asi toda la app respeta tu eleccion: OpenAI / Anthropic / Gemini,
  // aunque el llamador tenga un proveedor por defecto hardcodeado).
  let resolvedKey = apiKey;
  if (!resolvedKey) {
    try {
      const db = getDb();
      const keyRow = db.prepare("SELECT value FROM settings WHERE key = 'ai_api_key'").get();
      if (keyRow) resolvedKey = keyRow.value;
      const provRow = db.prepare("SELECT value FROM settings WHERE key = 'ai_provider'").get();
      if (provRow && provRow.value) provider = provRow.value;
    } catch {}
  }
  if (!resolvedKey) resolvedKey = process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY || '';

  if (!resolvedKey) {
    return { error: 'No hay API key configurado. Ve a Configuracion para agregar tu API key de Anthropic, OpenAI o Gemini.' };
  }

  return new Promise((resolve) => {
    let url, headers, body;

    if (provider === 'anthropic') {
      url = 'https://api.anthropic.com/v1/messages';
      headers = {
        'Content-Type': 'application/json',
        'x-api-key': resolvedKey,
        'anthropic-version': '2023-06-01',
      };
      body = JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 256,
        messages: [{ role: 'user', content: prompt }],
      });
    } else if (provider === 'gemini') {
      // Google Gemini (Generative Language API)
      url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent';
      headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': resolvedKey,
      };
      body = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 256 },
      });
    } else {
      // OpenAI
      url = 'https://api.openai.com/v1/chat/completions';
      headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${resolvedKey}`,
      };
      body = JSON.stringify({
        model: 'gpt-4o-mini',
        max_tokens: 256,
        messages: [{ role: 'user', content: prompt }],
      });
    }

    const parsedUrl = new URL(url);
    const options = {
      hostname: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          let text = '';
          if (provider === 'anthropic') {
            text = json.content?.[0]?.text || '';
          } else if (provider === 'gemini') {
            text = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
            if (!text && json.error) return resolve({ error: json.error.message || 'Gemini error' });
          } else {
            text = json.choices?.[0]?.message?.content || '';
          }
          resolve({ success: true, text: text.trim() });
        } catch (err) {
          resolve({ error: `Parse error: ${err.message}` });
        }
      });
    });

    req.on('error', (err) => {
      resolve({ error: err.message });
    });

    req.write(body);
    req.end();
  });
});

// ─── IPC: Facebook Pages ──────────────────────────────────────────

ipcMain.handle('fb:scrape-page-info', async (_, profileId, pageUrl) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const fb = require('./src/browser/automations');
    return await fb.scrapePageInfo(_page, pageUrl);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:scrape-page-followers', async (_, profileId, pageUrl, maxFollowers) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const fb = require('./src/browser/automations');
    return await fb.scrapePageFollowers(_page, pageUrl, maxFollowers);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:post-to-page', async (_, profileId, pageUrl, content) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const fb = require('./src/browser/automations');
    return await fb.postToPage(_page, pageUrl, content);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:invite-to-page', async (_, profileId, pageUrl, maxInvites) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const fb = require('./src/browser/automations');
    return await fb.inviteToPage(_page, pageUrl, maxInvites);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:scrape-page-reviews', async (_, profileId, pageUrl, maxReviews) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const fb = require('./src/browser/automations');
    return await fb.scrapePageReviews(_page, pageUrl, maxReviews);
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('fb:search-pages', async (_, profileId, keyword, maxResults) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const fb = require('./src/browser/automations');
    return await fb.searchPages(_page, keyword, maxResults);
  } catch (err) { return { error: err.message }; }
});

// ─── IPC: Generic Run Automation (for ProfileList context menu) ───
ipcMain.handle('fb:run-automation', async (_, profileId, actionId, config) => {
  try {
    const _entry = getActiveBrowsers().get(profileId);
    if (!_entry?.context) return { error: 'Browser not running' };
    const _page = _entry.context.pages()[0];
    if (!_page) return { error: 'No page available' };
    const fb = require('./src/browser/automations');
    const page = _page;
    let result;
    switch (actionId) {
      case 'mp-create': result = await fb.marketplaceCreateListing(page, config); break;
      case 'like': return await fb.likePosts(page, config.likeTargetUrl || 'https://facebook.com', config.maxLikes || 10);
      case 'like-comment': return await fb.likeComment(page, config.lcPostUrl || '', config.lcCommentMatch || '');
      case 'comment': return await fb.commentOnPosts(page, config.commentTargetUrl || 'https://facebook.com', (config.comments || '').split('\n'));
      case 'dm-send': return await fb.sendMessage(page, config.dmRecipient, config.dmMessage);
      case 'post-create': return await fb.createPost(page, { text: config.postText, photos: [] });
      case 'add-friend': return await fb.addFriends(page, (config.friendUrls || '').split('\n'), config.maxRequests || 20);
      case 'group-join': return await fb.joinGroup(page, config.groupUrl || '');
      case 'warmup': return await fb.warmupAccount(page, config);
      case 'edit-profile': return await fb.editProfileFull(page, { photoFolder: config.photoFolder, bios: config.bios });
      default: return { error: `Unknown action: ${actionId}` };
    }
    return await handleMarketplaceResult(result, profileId);
  } catch (err) { return { error: err.message }; }
});
