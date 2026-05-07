import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Animated, ScrollView, StyleSheet,
  Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { WebView } from 'react-native-webview';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as Battery from 'expo-battery';
import * as Network from 'expo-network';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import * as Notifications from 'expo-notifications';
import { StatusBar } from 'expo-status-bar';

// ─── Notification handler (must be set before any notification fires) ─
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

// ─── Constants ────────────────────────────────────────────────────
const LOCATION_TASK = 'bg-location';
const QUEUE_KEY = 'tracker_queue';
const DEFAULT_URL = 'https://script.google.com/macros/s/AKfycbxqJrD-9OOfhfLKMCzVACS4ibPjrEowdRiDOv5fAPm46Mgl1A47UUXF0CErqAkjRZWpJg/exec?lat=%LAT&lng=%LON&device=test&speed=%SPD&dir=%DIR&batt=%BAT';
const INTERVALS = [
  { label: '5с', value: 5000 },
  { label: '10с', value: 10000 },
  { label: '30с', value: 30000 },
  { label: '1хв', value: 60000 },
  { label: '5хв', value: 300000 },
];
const PARK_SPEED = 3;   // km/h — нижче цього вважається стоянка
const MAX_SPEED  = 250; // km/h — вище цього між точками = телепорт

// ─── Distance (meters) ────────────────────────────────────────────
function distanceMeters(c1, c2) {
  const R = 6371000;
  const dLat = (c2.latitude  - c1.latitude)  * Math.PI / 180;
  const dLon = (c2.longitude - c1.longitude) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(c1.latitude * Math.PI / 180) *
    Math.cos(c2.latitude * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ─── URL Builder ──────────────────────────────────────────────────
function buildUrl(template, deviceId, location, battery) {
  const { latitude, longitude, accuracy, speed, altitude } = location.coords;
  const timestamp = new Date(location.timestamp).toISOString();
  const device = encodeURIComponent(deviceId || '');
  let url = template
    .replace(/%25LAT|%LAT/g, latitude)
    .replace(/%25LON|%LON/g, longitude)
    .replace(/%25SPD|%SPD/g, speed != null ? (speed * 3.6).toFixed(1) : 0)
    .replace(/%25ALT|%ALT/g, altitude ?? 0)
    .replace(/%25ACC|%ACC/g, accuracy ?? 0)
    .replace(/%25TIME|%TIME/g, timestamp)
    .replace(/%25DEVICE|%DEVICE/g, device)
    .replace(/%25DIR|%DIR/g, location.coords.heading?.toFixed(0) ?? 0)
    .replace(/%25BAT|%BAT/g, battery ?? 0);
  if (url.includes('device=')) {
    url = url.replace(/device=[^&]*/g, `device=${device}`);
  } else {
    url += `&device=${device}`;
  }
  return url;
}

// ─── Queue ────────────────────────────────────────────────────────
async function enqueue(finalUrl) {
  const raw = await AsyncStorage.getItem(QUEUE_KEY);
  const q = raw ? JSON.parse(raw) : [];
  q.push({ url: finalUrl, ts: Date.now() });
  if (q.length > 500) q.splice(0, q.length - 500);
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(q));
}

async function getQueueCount() {
  const raw = await AsyncStorage.getItem(QUEUE_KEY);
  return raw ? JSON.parse(raw).length : 0;
}

async function flushQueue() {
  const raw = await AsyncStorage.getItem(QUEUE_KEY);
  if (!raw) return { flushed: 0, failed: 0 };
  const q = JSON.parse(raw);
  if (!q.length) return { flushed: 0, failed: 0 };
  const failedItems = [];
  let flushed = 0;
  for (const item of q) {
    try {
      const res = await fetch(item.url);
      if (res.ok) flushed++;
      else failedItems.push(item);
    } catch {
      failedItems.push(item);
    }
  }
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(failedItems));
  return { flushed, failed: failedItems.length };
}

// ─── Send with Retry ──────────────────────────────────────────────
async function sendWithRetry(finalUrl) {
  const attempt = () => fetch(finalUrl);
  try {
    const r = await attempt();
    if (r.ok) return { ok: true, status: r.status, queued: false };
    await new Promise(res => setTimeout(res, 4000));
    const r2 = await attempt();
    if (r2.ok) return { ok: true, status: r2.status, queued: false };
    await enqueue(finalUrl);
    return { ok: false, status: r2.status, queued: true };
  } catch {
    await new Promise(res => setTimeout(res, 4000));
    try {
      const r = await attempt();
      if (r.ok) return { ok: true, status: r.status, queued: false };
    } catch {}
    await enqueue(finalUrl);
    return { ok: false, status: null, queued: true };
  }
}

// ─── Mileage Storage ──────────────────────────────────────────────
function mileageKey(deviceId, date) {
  const id = (deviceId || '').trim().replace(/\s+/g, '_') || 'unknown';
  return `km_${id}_${date}`;
}

async function addMileageKm(km, deviceId) {
  if (km <= 0 || km > 10) return;
  const today = new Date().toISOString().slice(0, 10);
  const key = mileageKey(deviceId, today);
  const existing = parseFloat(await AsyncStorage.getItem(key) || '0');
  await AsyncStorage.setItem(key, String((existing + km).toFixed(3)));
}

async function getMileageStats(deviceId) {
  const today = new Date();
  let todayKm = 0, weekKm = 0, monthKm = 0;
  for (let i = 0; i < 31; i++) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const key = mileageKey(deviceId, d.toISOString().slice(0, 10));
    const km = parseFloat(await AsyncStorage.getItem(key) || '0');
    if (i === 0) todayKm += km;
    if (i < 7)  weekKm  += km;
    monthKm += km;
  }
  return { today: todayKm, week: weekKm, month: monthKm };
}

// ─── Watchdog Notification ────────────────────────────────────────
const WATCHDOG_ID = 'gps-watchdog';

async function scheduleWatchdog(intervalMs) {
  await Notifications.cancelScheduledNotificationAsync(WATCHDOG_ID).catch(() => {});
  const seconds = Math.max(Math.round((intervalMs * 3) / 1000), 60);
  await Notifications.scheduleNotificationAsync({
    identifier: WATCHDOG_ID,
    content: {
      title: '⚠ GPS Tracker зупинено',
      body: 'Трекінг не надсилає дані. Перевірте додаток.',
      sound: true,
    },
    trigger: { seconds },
  }).catch(() => {});
}

async function cancelWatchdog() {
  await Notifications.cancelScheduledNotificationAsync(WATCHDOG_ID).catch(() => {});
}

// ─── GPS Quality ──────────────────────────────────────────────────
function gpsQuality(accuracy) {
  if (accuracy == null) return { color: '#3a5a6a', label: 'GPS' };
  if (accuracy <= 10)   return { color: '#00e676', label: `±${accuracy.toFixed(0)}м` };
  if (accuracy <= 30)   return { color: '#ffab40', label: `±${accuracy.toFixed(0)}м` };
  return { color: '#ff5252', label: `±${accuracy.toFixed(0)}м` };
}

// ─── Map HTML ─────────────────────────────────────────────────────
const MAP_HTML = `<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
  html,body,#map{margin:0;padding:0;width:100%;height:100%;background:#0d1117;}
  .leaflet-control-attribution{display:none;}
</style>
</head>
<body>
<div id="map"></div>
<script>
  var map=L.map('map',{zoomControl:false}).setView([49,31],15);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19}).addTo(map);
  var trail=L.polyline([],{color:'#00d4ff',weight:3,opacity:0.85}).addTo(map);
  var liveMarker=null;
  var centered=false;

  // Жива позиція — оновлюється кожну секунду
  function updateLive(lat,lng){
    var ll=[lat,lng];
    if(!liveMarker){
      liveMarker=L.circleMarker(ll,{radius:9,color:'#00d4ff',fillColor:'#fff',fillOpacity:1,weight:2.5}).addTo(map);
    } else {
      liveMarker.setLatLng(ll);
    }
    if(!centered){map.setView(ll,16);centered=true;}
    else{map.panTo(ll);}
  }

  // Відправлена точка — додається до маршруту
  function update(lat,lng){
    trail.addLatLng([lat,lng]);
  }

  function resetTrail(){
    trail.setLatLngs([]);
    if(liveMarker){map.removeLayer(liveMarker);liveMarker=null;}
    centered=false;
  }
</script>
</body></html>`;

// ─── Background Task ──────────────────────────────────────────────
TaskManager.defineTask(LOCATION_TASK, async ({ data, error }) => {
  if (error || !data?.locations?.length) return;
  const url      = await AsyncStorage.getItem('tracker_url');
  const deviceId = await AsyncStorage.getItem('tracker_device_id');
  if (!url) return;
  const loc = data.locations[0];
  if ((loc.coords.accuracy ?? 999) > 30) return;
  const battery = await Battery.getBatteryLevelAsync().then(l => Math.round(l * 100)).catch(() => null);
  const result = await sendWithRetry(buildUrl(url, deviceId, loc, battery));
  if (result.ok) {
    const intervalMs = parseInt(await AsyncStorage.getItem('tracker_interval') || '10000');
    await scheduleWatchdog(intervalMs);
  }
});

// ─── Helpers ──────────────────────────────────────────────────────
function formatUptime(ms) {
  const s   = Math.floor(ms / 1000);
  const h   = String(Math.floor(s / 3600)).padStart(2, '0');
  const m   = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

function netStatus(type) {
  if (!type || type === 'NONE' || type === 'UNKNOWN') return { label: 'ОФЛАЙН', color: '#ff5252' };
  if (String(type).includes('WIFI')) return { label: 'WiFi', color: '#00e676' };
  return { label: '4G', color: '#00d4ff' };
}

function batColor(pct) {
  if (pct == null) return '#3a5a6a';
  if (pct <= 15)   return '#ff5252';
  if (pct <= 30)   return '#ffab40';
  return '#4a9a7a';
}

// ─── Component ────────────────────────────────────────────────────
export default function App() {
  const [screen, setScreen]               = useState('main');
  const [pinInput, setPinInput]           = useState('');
  const [pinMode, setPinMode]             = useState('unlock');
  const [tempPin, setTempPin]             = useState('');
  const [savedPin, setSavedPin]           = useState('1234');

  const [url, setUrl]                     = useState(DEFAULT_URL);
  const [deviceId, setDeviceId]           = useState('');
  const [savedCars, setSavedCars]         = useState([]);
  const [suggestions, setSuggestions]     = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedInterval, setSelectedInterval] = useState(INTERVALS[1]);

  const [tracking, setTracking]           = useState(false);
  const [battery, setBattery]             = useState(null);
  const [netType, setNetType]             = useState(null);
  const [isOnline, setIsOnline]           = useState(true);
  const [currentLocation, setCurrentLocation] = useState(null);
  const [sentCount, setSentCount]         = useState(0);
  const [errorCount, setErrorCount]       = useState(0);
  const [queueCount, setQueueCount]       = useState(0);
  const [startTs, setStartTs]             = useState(null);
  const [uptime, setUptime]               = useState('00:00:00');
  const [lastStatus, setLastStatus]       = useState(null);
  const [logs, setLogs]                   = useState([]);
  const [tripKm, setTripKm]               = useState(0);
  const [maxSpeed, setMaxSpeed]           = useState(0);
  const [avgSpeed, setAvgSpeed]           = useState(0);
  const [mileageStats, setMileageStats]   = useState({ today: 0, week: 0, month: 0 });
  const [showMap, setShowMap]             = useState(true);

  const timerRef       = useRef(null);
  const uptimeRef      = useRef(null);
  const intervalRef    = useRef(selectedInterval.value);
  const sentRef        = useRef(0);
  const errRef         = useRef(0);
  const watchRef       = useRef(null);
  const lastLocRef     = useRef(null);
  const lastSentLocRef = useRef(null);
  const isSendingRef   = useRef(false);
  const tripKmRef      = useRef(0);
  const maxSpeedRef    = useRef(0);
  const speedSumRef    = useRef(0);
  const speedCountRef  = useRef(0);
  const webViewRef     = useRef(null);
  const pulseScale     = useRef(new Animated.Value(1)).current;
  const pulseOpacity   = useRef(new Animated.Value(1)).current;

  // ── Notification permission ────────────────────────────────────
  useEffect(() => {
    Notifications.requestPermissionsAsync().catch(() => {});
  }, []);

  // ── Keep intervalRef in sync ───────────────────────────────────
  useEffect(() => {
    intervalRef.current = selectedInterval.value;
  }, [selectedInterval]);

  // ── Load settings ──────────────────────────────────────────────
  useEffect(() => {
    AsyncStorage.multiGet([
      'tracker_url', 'tracker_device_id', 'tracker_pin', 'tracker_interval', 'tracker_saved_cars',
    ]).then(vals => {
      setUrl(vals[0][1] || DEFAULT_URL);
      if (vals[1][1]) setDeviceId(vals[1][1]);
      if (vals[2][1]) setSavedPin(vals[2][1]);
      if (vals[3][1]) {
        const found = INTERVALS.find(i => i.value === parseInt(vals[3][1]));
        if (found) setSelectedInterval(found);
      }
      if (vals[4][1]) {
        try { setSavedCars(JSON.parse(vals[4][1])); } catch {}
      }
      getMileageStats(vals[1][1] || '').then(setMileageStats);
    });
    getQueueCount().then(setQueueCount);
  }, []);

  // ── Refresh mileage stats when car changes ─────────────────────
  useEffect(() => {
    if (deviceId) getMileageStats(deviceId).then(setMileageStats);
  }, [deviceId]);

  // ── Battery polling ────────────────────────────────────────────
  useEffect(() => {
    const update = async () => {
      try { setBattery(Math.round((await Battery.getBatteryLevelAsync()) * 100)); } catch {}
    };
    update();
    const t = setInterval(update, 30000);
    return () => clearInterval(t);
  }, []);

  // ── Network polling ────────────────────────────────────────────
  useEffect(() => {
    const update = async () => {
      try {
        const s = await Network.getNetworkStateAsync();
        setIsOnline(!!s.isConnected);
        setNetType(s.type ?? null);
      } catch {}
    };
    update();
    const t = setInterval(update, 5000);
    return () => clearInterval(t);
  }, []);

  // ── Flush queue ────────────────────────────────────────────────
  const tryFlushQueue = useCallback(async () => {
    if (!isOnline) { addLog('Немає інтернету', false); return; }
    addLog('Відправка черги...', true);
    const { flushed, failed } = await flushQueue();
    getQueueCount().then(setQueueCount);
    if (flushed > 0 && failed === 0) addLog(`✓ Черга: відправлено ${flushed} точок`, true);
    else if (flushed > 0) addLog(`Черга: ${flushed} відправлено, ${failed} помилок`, false);
    else addLog(`Черга: всі ${failed} точок не вдалось відправити — перевірте URL`, false);
  }, [isOnline]);

  useEffect(() => {
    if (isOnline && url) tryFlushQueue();
  }, [isOnline]);

  // ── Uptime timer ───────────────────────────────────────────────
  useEffect(() => {
    if (tracking && startTs) {
      uptimeRef.current = setInterval(() => setUptime(formatUptime(Date.now() - startTs)), 1000);
    } else {
      clearInterval(uptimeRef.current);
      setUptime('00:00:00');
    }
    return () => clearInterval(uptimeRef.current);
  }, [tracking, startTs]);

  // ── Pulse animation ────────────────────────────────────────────
  useEffect(() => {
    if (tracking) {
      Animated.loop(Animated.sequence([
        Animated.parallel([
          Animated.timing(pulseScale,   { toValue: 2.2, duration: 1000, useNativeDriver: true }),
          Animated.timing(pulseOpacity, { toValue: 0,   duration: 1000, useNativeDriver: true }),
        ]),
        Animated.parallel([
          Animated.timing(pulseScale,   { toValue: 1, duration: 0, useNativeDriver: true }),
          Animated.timing(pulseOpacity, { toValue: 1, duration: 0, useNativeDriver: true }),
        ]),
      ])).start();
    } else {
      pulseScale.stopAnimation();   pulseScale.setValue(1);
      pulseOpacity.stopAnimation(); pulseOpacity.setValue(1);
    }
  }, [tracking]);

  const addLog = (msg, ok) => {
    const time = new Date().toLocaleTimeString();
    setLogs(prev => [`[${time}] ${msg}`, ...prev].slice(0, 100));
    setLastStatus({ message: msg, ok });
  };

  // ── Send point ─────────────────────────────────────────────────
  const sendPoint = useCallback(async (loc) => {
    if (isSendingRef.current) return;

    // Accuracy filter
    if ((loc.coords.accuracy ?? 999) > 30) {
      addLog(`⚠ Слабкий GPS (±${loc.coords.accuracy?.toFixed(0)}м) — пропущено`, false);
      return;
    }

    // Anti-teleport filter
    if (lastSentLocRef.current) {
      const dt = (loc.timestamp - lastSentLocRef.current.timestamp) / 1000;
      const d  = distanceMeters(lastSentLocRef.current.coords, loc.coords);
      if (dt > 0 && (d / dt) * 3.6 > MAX_SPEED) {
        addLog(`⚠ Телепорт — пропущено`, false);
        return;
      }
    }

    isSendingRef.current = true;
    try {
      const bat = await Battery.getBatteryLevelAsync().then(l => Math.round(l * 100)).catch(() => null);
      const finalUrl = buildUrl(url, deviceId, loc, bat);
      const result   = await sendWithRetry(finalUrl);

      // Update mileage
      if (lastSentLocRef.current) {
        const km = distanceMeters(lastSentLocRef.current.coords, loc.coords) / 1000;
        if (km > 0 && km < 10) {
          tripKmRef.current += km;
          setTripKm(parseFloat(tripKmRef.current.toFixed(2)));
          await addMileageKm(km, deviceId);
          getMileageStats(deviceId).then(setMileageStats);
        }
      }

      // Update speed stats
      const spd = loc.coords.speed != null ? loc.coords.speed * 3.6 : 0;
      if (spd > 0) {
        if (spd > maxSpeedRef.current) { maxSpeedRef.current = spd; setMaxSpeed(Math.round(spd)); }
        speedSumRef.current += spd;
        speedCountRef.current += 1;
        setAvgSpeed(Math.round(speedSumRef.current / speedCountRef.current));
      }

      lastSentLocRef.current = loc;

      // Update mini-map
      if (webViewRef.current) {
        const { latitude, longitude } = loc.coords;
        webViewRef.current.injectJavaScript(`update(${latitude},${longitude});true;`);
      }

      if (result.queued) {
        const qc = await getQueueCount();
        setQueueCount(qc);
        addLog(`В черзі (${qc}) — немає мережі`, false);
      } else if (result.ok) {
        sentRef.current++;
        setSentCount(sentRef.current);
        addLog(`✓ ${deviceId} → ${result.status}`, true);
        scheduleWatchdog(intervalRef.current);
      } else {
        errRef.current++;
        setErrorCount(errRef.current);
        addLog(`Помилка → ${result.status}`, false);
      }
    } catch (e) {
      errRef.current++;
      setErrorCount(errRef.current);
      addLog(`GPS: ${e.message}`, false);
    } finally {
      isSendingRef.current = false;
    }
  }, [url, deviceId]);

  // ── Tick (time-based) ──────────────────────────────────────────
  const tick = useCallback(async () => {
    const loc = lastLocRef.current;
    if (!loc) { addLog('GPS: очікування сигналу...', false); return; }
    await sendPoint(loc);
  }, [sendPoint]);

  // ── Start / Stop ───────────────────────────────────────────────
  const startTracking = async (silent = false) => {
    if (!url.trim())      { if (!silent) Alert.alert('Помилка', 'Введіть URL у налаштуваннях'); return; }
    if (!deviceId.trim()) { if (!silent) Alert.alert('Помилка', 'Введіть номер авто'); return; }

    const { status: fg } = await Location.requestForegroundPermissionsAsync();
    if (fg !== 'granted') { if (!silent) Alert.alert('Немає дозволу GPS'); return; }
    let bg = 'denied';
    try { ({ status: bg } = await Location.requestBackgroundPermissionsAsync()); } catch {}

    const updatedCars = [deviceId.trim(), ...savedCars.filter(c => c !== deviceId.trim())].slice(0, 10);
    setSavedCars(updatedCars);
    await AsyncStorage.multiSet([
      ['tracker_url',        url],
      ['tracker_device_id',  deviceId],
      ['tracker_interval',   String(selectedInterval.value)],
      ['tracker_saved_cars', JSON.stringify(updatedCars)],
    ]);

    sentRef.current = 0; errRef.current = 0; tripKmRef.current = 0;
    maxSpeedRef.current = 0; speedSumRef.current = 0; speedCountRef.current = 0;
    setSentCount(0); setErrorCount(0); setTripKm(0); setMaxSpeed(0); setAvgSpeed(0);
    setStartTs(Date.now());
    setTracking(true);
    await activateKeepAwakeAsync();
    scheduleWatchdog(selectedInterval.value);
    addLog('▶ Трекінг запущено', true);

    if (webViewRef.current) {
      webViewRef.current.injectJavaScript(`resetTrail();true;`);
    }

    watchRef.current = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.BestForNavigation, timeInterval: 1000, distanceInterval: 5 },
      loc => {
        lastLocRef.current = loc;
        setCurrentLocation(loc);

        // Оновлюємо позицію на карті в реальному часі
        if (webViewRef.current) {
          const { latitude, longitude } = loc.coords;
          webViewRef.current.injectJavaScript(`updateLive(${latitude},${longitude});true;`);
        }

        // Distance trigger — тільки якщо рухається
        const speedKmh = (loc.coords.speed ?? 0) * 3.6;
        if (speedKmh >= PARK_SPEED && lastSentLocRef.current) {
          const d = distanceMeters(lastSentLocRef.current.coords, loc.coords);
          if (d >= 25) sendPoint(loc);
        }
      }
    );

    if (bg === 'granted') {
      try {
        await Location.startLocationUpdatesAsync(LOCATION_TASK, {
          accuracy:         Location.Accuracy.BestForNavigation,
          timeInterval:     selectedInterval.value,
          distanceInterval: 0,
          activityType:     Location.ActivityType.AutomotiveNavigation,
          foregroundService: {
            notificationTitle: 'GPS Tracker',
            notificationBody:  `Авто: ${deviceId} | активний`,
            notificationColor: '#00d4ff',
          },
        });
        return;
      } catch {}
    }
    setTimeout(tick, 1500);
    timerRef.current = setInterval(tick, selectedInterval.value);
  };

  const stopTracking = async () => {
    clearInterval(timerRef.current); timerRef.current = null;
    if (watchRef.current) { watchRef.current.remove(); watchRef.current = null; }
    lastLocRef.current     = null;
    lastSentLocRef.current = null;
    isSendingRef.current   = false;
    if (await TaskManager.isTaskRegisteredAsync(LOCATION_TASK)) {
      await Location.stopLocationUpdatesAsync(LOCATION_TASK);
    }
    cancelWatchdog();
    deactivateKeepAwake();
    setTracking(false); setStartTs(null);
    addLog('⏹ Трекінг зупинено', false);
  };

  // ── PIN logic ──────────────────────────────────────────────────
  const handlePin = (digit) => {
    if (digit === '⌫') { setPinInput(p => p.slice(0, -1)); return; }
    const next = pinInput + digit;
    setPinInput(next);
    if (next.length < 4) return;
    setTimeout(() => {
      if (pinMode === 'unlock') {
        if (next === savedPin) { setPinInput(''); setScreen('settings'); }
        else { Alert.alert('Невірний PIN'); setPinInput(''); }
      } else if (pinMode === 'change_old') {
        if (next === savedPin) { setPinInput(''); setPinMode('change_new'); }
        else { Alert.alert('Невірний PIN'); setPinInput(''); }
      } else if (pinMode === 'change_new') {
        setTempPin(next); setPinInput(''); setPinMode('change_confirm');
      } else if (pinMode === 'change_confirm') {
        if (next === tempPin) {
          AsyncStorage.setItem('tracker_pin', next);
          setSavedPin(next);
          Alert.alert('PIN змінено ✓');
          setPinInput(''); setPinMode('unlock'); setScreen('settings');
        } else {
          Alert.alert('PIN не співпадає'); setPinInput(''); setPinMode('change_new');
        }
      }
    }, 100);
  };

  // ════════════════════════════════════════════════════════════════
  // SCREENS
  // ════════════════════════════════════════════════════════════════

  // ── PIN Screen ─────────────────────────────────────────────────
  if (screen === 'pinEntry') {
    const titles = {
      unlock:         'Введіть PIN',
      change_old:     'Поточний PIN',
      change_new:     'Новий PIN',
      change_confirm: 'Повторіть PIN',
    };
    return (
      <View style={s.container}>
        <StatusBar style="light" />
        <TouchableOpacity style={s.backBtn} onPress={() => { setScreen('main'); setPinInput(''); setPinMode('unlock'); }}>
          <Text style={s.backText}>‹ Назад</Text>
        </TouchableOpacity>
        <Text style={s.pinTitle}>{titles[pinMode]}</Text>
        <View style={s.pinDots}>
          {[0,1,2,3].map(i => <View key={i} style={[s.pinDot, pinInput.length > i && s.pinDotFill]} />)}
        </View>
        <View style={s.keypad}>
          {['1','2','3','4','5','6','7','8','9','','0','⌫'].map((k, i) => (
            <TouchableOpacity key={i} style={[s.key, !k && { opacity: 0 }]} onPress={() => k && handlePin(k)} disabled={!k}>
              <Text style={s.keyText}>{k}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>
    );
  }

  // ── Settings Screen ────────────────────────────────────────────
  if (screen === 'settings') {
    return (
      <View style={s.container}>
        <StatusBar style="light" />
        <ScrollView contentContainerStyle={{ padding: 20, paddingTop: 60, paddingBottom: 40 }}>
          <TouchableOpacity style={s.backBtn} onPress={() => setScreen('main')}>
            <Text style={s.backText}>‹ Назад</Text>
          </TouchableOpacity>
          <Text style={s.settingsTitle}>НАЛАШТУВАННЯ</Text>
          <View style={s.card}>
            <Text style={s.cardLabel}>🔗  URL СЕРВЕРА</Text>
            <TextInput
              style={s.settingsInput}
              value={url}
              onChangeText={setUrl}
              placeholder="https://..."
              placeholderTextColor="#2a3a4a"
              autoCapitalize="none"
              keyboardType="url"
              multiline
            />
          </View>
          <View style={s.card}>
            <Text style={s.cardLabel}>🔑  PIN КОД</Text>
            <Text style={s.hint}>Захищає URL та налаштування від водіїв</Text>
            <TouchableOpacity style={s.outlineBtn} onPress={() => { setPinInput(''); setPinMode('change_old'); setScreen('pinEntry'); }}>
              <Text style={s.outlineBtnText}>Змінити PIN</Text>
            </TouchableOpacity>
          </View>
          <TouchableOpacity
            style={[s.btn, s.btnStart, { marginTop: 8 }]}
            onPress={() => { AsyncStorage.setItem('tracker_url', url); setScreen('main'); }}
          >
            <Text style={s.btnText}>ЗБЕРЕГТИ</Text>
          </TouchableOpacity>
        </ScrollView>
      </View>
    );
  }

  // ── Stats Screen ───────────────────────────────────────────────
  if (screen === 'stats') {
    return (
      <View style={s.container}>
        <StatusBar style="light" />
        <ScrollView contentContainerStyle={{ padding: 20, paddingTop: 60, paddingBottom: 40 }}>
          <TouchableOpacity style={s.backBtn} onPress={() => setScreen('main')}>
            <Text style={s.backText}>‹ Назад</Text>
          </TouchableOpacity>
          <Text style={s.settingsTitle}>КІЛОМЕТРАЖ</Text>

          <View style={s.card}>
            <Text style={s.cardLabel}>📅  СЬОГОДНІ</Text>
            <Text style={s.bigKm}>{mileageStats.today.toFixed(1)} <Text style={s.kmUnit}>км</Text></Text>
          </View>
          <View style={s.card}>
            <Text style={s.cardLabel}>📅  ЦЕЙ ТИЖДЕНЬ (7 днів)</Text>
            <Text style={s.bigKm}>{mileageStats.week.toFixed(1)} <Text style={s.kmUnit}>км</Text></Text>
          </View>
          <View style={s.card}>
            <Text style={s.cardLabel}>📅  ЦЕЙ МІСЯЦЬ (30 днів)</Text>
            <Text style={s.bigKm}>{mileageStats.month.toFixed(1)} <Text style={s.kmUnit}>км</Text></Text>
          </View>

          <Text style={{ color: '#2a4a5a', fontSize: 11, textAlign: 'center', marginTop: 12, lineHeight: 18 }}>
            * Орієнтовні дані на основі GPS точок.{'\n'}
            Враховуються тільки точки з точністю ±30м і менше.
          </Text>
        </ScrollView>
      </View>
    );
  }

  // ── Main Screen ────────────────────────────────────────────────
  const net = netStatus(netType);
  const loc = currentLocation;
  const gps = gpsQuality(loc?.coords?.accuracy);

  return (
    <View style={s.container}>
      <StatusBar style="light" />

      {/* Header */}
      <View style={s.header}>
        <View>
          <Text style={s.appName}>GPS TRACKER</Text>
          {tracking && <Text style={s.appSub}>{deviceId}</Text>}
        </View>
        <View style={s.headerRight}>
          <Text style={[s.netLabel, { color: net.color }]}>{net.label}</Text>
          {battery != null && (
            <Text style={[s.batLabel, { color: batColor(battery) }]}>{battery}%</Text>
          )}
          <View style={s.gpsBadge}>
            <View style={[s.gpsDot, { backgroundColor: gps.color }]} />
            <Text style={[s.gpsLabel, { color: gps.color }]}>{gps.label}</Text>
          </View>
          <View style={s.dotWrap}>
            {tracking && (
              <Animated.View style={[s.pulseDot, { transform: [{ scale: pulseScale }], opacity: pulseOpacity }]} />
            )}
            <View style={[s.dot, { backgroundColor: tracking ? '#00e676' : '#252525' }]} />
          </View>
          <TouchableOpacity onPress={() => { setPinInput(''); setPinMode('unlock'); setScreen('pinEntry'); }}>
            <Text style={s.gearIcon}>⚙</Text>
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={s.scroll}>

        {/* Car number */}
        <View style={s.card}>
          <Text style={s.cardLabel}>🚗  НОМЕР АВТО</Text>
          <TextInput
            style={s.carInput}
            value={deviceId}
            onChangeText={text => {
              setDeviceId(text);
              const filtered = savedCars.filter(c =>
                c.toLowerCase().includes(text.toLowerCase()) && c !== text
              );
              setSuggestions(filtered);
              setShowSuggestions(filtered.length > 0 && text.length > 0);
            }}
            onFocus={() => {
              if (savedCars.length > 0 && deviceId.length === 0) {
                setSuggestions(savedCars);
                setShowSuggestions(true);
              }
            }}
            onBlur={() => setTimeout(() => setShowSuggestions(false), 150)}
            placeholder="AA 1234 BB"
            placeholderTextColor="#1a2a3a"
            autoCapitalize="characters"
            editable={!tracking}
          />
          {showSuggestions && (
            <View style={s.suggestionsBox}>
              {suggestions.map((item, idx) => (
                <TouchableOpacity
                  key={idx}
                  style={[s.suggestionItem, idx < suggestions.length - 1 && s.suggestionBorder]}
                  onPress={() => {
                    setDeviceId(item);
                    setShowSuggestions(false);
                  }}
                >
                  <Text style={s.suggestionText}>{item}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </View>

        {/* Interval */}
        <View style={s.card}>
          <Text style={s.cardLabel}>⏱  ІНТЕРВАЛ</Text>
          <View style={s.chipRow}>
            {INTERVALS.map(item => (
              <TouchableOpacity
                key={item.value}
                style={[s.chip, selectedInterval.value === item.value && s.chipOn]}
                onPress={() => !tracking && setSelectedInterval(item)}
                disabled={tracking}
              >
                <Text style={[s.chipText, selectedInterval.value === item.value && s.chipTextOn]}>
                  {item.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {/* Button */}
        <TouchableOpacity
          style={[s.btn, tracking ? s.btnStop : s.btnStart]}
          onPress={tracking ? stopTracking : () => startTracking(false)}
          activeOpacity={0.82}
        >
          <Text style={s.btnText}>{tracking ? '⏹  ЗУПИНИТИ' : '▶  ЗАПУСТИТИ'}</Text>
        </TouchableOpacity>

        {/* Queue banner */}
        {queueCount > 0 && (
          <View style={s.queueBanner}>
            <Text style={s.queueText}>📦 {queueCount} точок у черзі</Text>
            <TouchableOpacity onPress={tryFlushQueue} style={s.queueBtn}>
              <Text style={s.queueBtnText}>Надіслати зараз</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Stats row */}
        {tracking && (
          <>
            <View style={s.statsRow}>
              <View style={s.statBox}>
                <Text style={s.statNum}>{sentCount}</Text>
                <Text style={s.statLabel}>Відправлено</Text>
              </View>
              <View style={[s.statBox, errorCount > 0 && s.statBoxErr]}>
                <Text style={[s.statNum, errorCount > 0 && { color: '#ff5252' }]}>{errorCount}</Text>
                <Text style={s.statLabel}>Помилок</Text>
              </View>
              <View style={s.statBox}>
                <Text style={[s.statNum, { fontSize: 15 }]}>{uptime}</Text>
                <Text style={s.statLabel}>Час роботи</Text>
              </View>
              <View style={s.statBox}>
                <Text style={[s.statNum, { fontSize: 18 }]}>{tripKm.toFixed(1)}</Text>
                <Text style={s.statLabel}>км поїздки</Text>
              </View>
            </View>
            <View style={s.statsRow}>
              <View style={s.statBox}>
                <Text style={[s.statNum, { color: '#ff6b35' }]}>{maxSpeed}</Text>
                <Text style={s.statLabel}>макс км/год</Text>
              </View>
              <View style={s.statBox}>
                <Text style={[s.statNum, { color: '#4fc3f7' }]}>{avgSpeed}</Text>
                <Text style={s.statLabel}>сер км/год</Text>
              </View>
            </View>
          </>
        )}

        {/* GPS info */}
        {loc && (
          <View style={[s.card, { gap: 10 }]}>
            <View style={s.coordRow}>
              <Text style={s.coordLabel}>LAT</Text>
              <Text style={s.coordVal}>{loc.coords.latitude.toFixed(6)}</Text>
            </View>
            <View style={s.divider} />
            <View style={s.coordRow}>
              <Text style={s.coordLabel}>LNG</Text>
              <Text style={s.coordVal}>{loc.coords.longitude.toFixed(6)}</Text>
            </View>
            {loc.coords.speed > 0 && <>
              <View style={s.divider} />
              <View style={s.coordRow}>
                <Text style={s.coordLabel}>КМ/ГОД</Text>
                <Text style={s.coordVal}>{(loc.coords.speed * 3.6).toFixed(1)}</Text>
              </View>
            </>}
            <View style={s.divider} />
            <View style={s.coordRow}>
              <Text style={s.coordLabel}>ТОЧНІСТЬ</Text>
              <Text style={[s.coordVal, { color: gps.color }]}>{loc.coords.accuracy?.toFixed(0)} м</Text>
            </View>
          </View>
        )}

        {/* Mini-map */}
        <View style={s.card}>
          <TouchableOpacity onPress={() => setShowMap(v => !v)} style={s.mapHeader}>
            <Text style={s.cardLabel}>🗺  КАРТА МАРШРУТУ</Text>
            <Text style={[s.cardLabel, { fontSize: 14 }]}>{showMap ? '▲' : '▼'}</Text>
          </TouchableOpacity>
          {showMap && (
            <View style={s.mapContainer}>
              <WebView
                ref={webViewRef}
                source={{ html: MAP_HTML }}
                style={s.map}
                scrollEnabled={false}
                javaScriptEnabled
              />
            </View>
          )}
        </View>

        {/* Mileage summary */}
        <TouchableOpacity
          style={s.card}
          onPress={() => { getMileageStats(deviceId).then(setMileageStats); setScreen('stats'); }}
        >
          <Text style={s.cardLabel}>📊  КІЛОМЕТРАЖ (натисніть для деталей)</Text>
          <View style={s.mileageRow}>
            <View style={s.mileageItem}>
              <Text style={s.mileageNum}>{mileageStats.today.toFixed(1)}</Text>
              <Text style={s.mileageLbl}>сьогодні</Text>
            </View>
            <View style={s.mileageDivider} />
            <View style={s.mileageItem}>
              <Text style={s.mileageNum}>{mileageStats.week.toFixed(1)}</Text>
              <Text style={s.mileageLbl}>тиждень</Text>
            </View>
            <View style={s.mileageDivider} />
            <View style={s.mileageItem}>
              <Text style={s.mileageNum}>{mileageStats.month.toFixed(1)}</Text>
              <Text style={s.mileageLbl}>місяць</Text>
            </View>
          </View>
        </TouchableOpacity>

        {/* Last status */}
        {lastStatus && (
          <Text style={[s.statusText, { color: lastStatus.ok ? '#00e676' : '#ff5252' }]}>
            {lastStatus.message}
          </Text>
        )}

        {/* Log */}
        {logs.length > 0 && (
          <View style={s.card}>
            <Text style={s.cardLabel}>📋  ЛОГ</Text>
            <ScrollView style={{ maxHeight: 130 }} nestedScrollEnabled>
              {logs.map((l, i) => (
                <Text key={i} style={[s.logText, i === 0 && s.logTextNew]}>{l}</Text>
              ))}
            </ScrollView>
          </View>
        )}

      </ScrollView>
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────
const ACCENT  = '#00d4ff';
const BG      = '#080c14';
const CARD    = 'rgba(255,255,255,0.04)';
const BORDER  = 'rgba(255,255,255,0.07)';

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: BG },

  header:      { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingTop: 54, paddingBottom: 14 },
  appName:     { color: '#fff', fontSize: 18, fontWeight: '800', letterSpacing: 3 },
  appSub:      { color: ACCENT, fontSize: 11, letterSpacing: 2, marginTop: 2 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  netLabel:    { fontSize: 11, fontWeight: '700', letterSpacing: 0.5 },
  batLabel:    { fontSize: 12, fontWeight: '600' },

  gpsBadge:  { flexDirection: 'row', alignItems: 'center', gap: 4 },
  gpsDot:    { width: 6, height: 6, borderRadius: 3 },
  gpsLabel:  { fontSize: 10, fontWeight: '700' },

  dotWrap:   { width: 18, height: 18, alignItems: 'center', justifyContent: 'center' },
  dot:       { width: 10, height: 10, borderRadius: 5, position: 'absolute' },
  pulseDot:  { width: 10, height: 10, borderRadius: 5, backgroundColor: '#00e676', position: 'absolute' },
  gearIcon:  { color: '#3a5a6a', fontSize: 20 },

  scroll: { paddingHorizontal: 16, paddingBottom: 40 },

  card:      { backgroundColor: CARD, borderRadius: 16, borderWidth: 1, borderColor: BORDER, padding: 16, marginBottom: 10 },
  cardLabel: { color: '#2a5a6a', fontSize: 10, fontWeight: '700', letterSpacing: 1.5, marginBottom: 10 },

  carInput: { color: '#fff', fontSize: 30, fontWeight: '800', letterSpacing: 4, paddingVertical: 4 },

  suggestionsBox:   { marginTop: 8, borderRadius: 10, borderWidth: 1, borderColor: BORDER, backgroundColor: '#0d1f2d', overflow: 'hidden' },
  suggestionItem:   { paddingVertical: 10, paddingHorizontal: 12 },
  suggestionBorder: { borderBottomWidth: 1, borderBottomColor: BORDER },
  suggestionText:   { color: '#fff', fontSize: 20, fontWeight: '700', letterSpacing: 3 },

  chipRow:    { flexDirection: 'row', gap: 8 },
  chip:       { flex: 1, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderColor: BORDER, alignItems: 'center', backgroundColor: 'rgba(255,255,255,0.02)' },
  chipOn:     { borderColor: ACCENT, backgroundColor: 'rgba(0,212,255,0.1)' },
  chipText:   { color: '#2a4a5a', fontSize: 12, fontWeight: '600' },
  chipTextOn: { color: ACCENT },

  btn:      { padding: 18, borderRadius: 16, alignItems: 'center', marginBottom: 10, elevation: 6 },
  btnStart: { backgroundColor: '#1565c0' },
  btnStop:  { backgroundColor: '#b71c1c' },
  btnText:  { color: '#fff', fontSize: 14, fontWeight: '800', letterSpacing: 2 },

  queueBanner:  { backgroundColor: 'rgba(255,171,64,0.08)', borderRadius: 12, borderWidth: 1, borderColor: 'rgba(255,171,64,0.25)', padding: 10, marginBottom: 10, alignItems: 'center', gap: 8 },
  queueText:    { color: '#ffab40', fontSize: 12 },
  queueBtn:     { backgroundColor: 'rgba(255,171,64,0.2)', paddingHorizontal: 14, paddingVertical: 6, borderRadius: 8 },
  queueBtnText: { color: '#ffab40', fontSize: 12, fontWeight: '700' },

  statsRow:   { flexDirection: 'row', gap: 8, marginBottom: 10 },
  statBox:    { flex: 1, backgroundColor: CARD, borderRadius: 14, borderWidth: 1, borderColor: BORDER, padding: 10, alignItems: 'center' },
  statBoxErr: { borderColor: 'rgba(255,82,82,0.25)', backgroundColor: 'rgba(255,82,82,0.04)' },
  statNum:    { color: ACCENT, fontSize: 20, fontWeight: '800' },
  statLabel:  { color: '#2a4a5a', fontSize: 9, letterSpacing: 1, marginTop: 2 },

  coordRow:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  coordLabel: { color: '#2a4a5a', fontSize: 10, fontWeight: '700', letterSpacing: 1.5 },
  coordVal:   { color: '#7ab0c0', fontSize: 14, fontWeight: '600' },
  divider:    { height: 1, backgroundColor: BORDER },

  mapHeader:    { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  mapContainer: { height: 220, borderRadius: 10, overflow: 'hidden', marginTop: 4 },
  map:          { flex: 1 },

  mileageRow:     { flexDirection: 'row', alignItems: 'center' },
  mileageItem:    { flex: 1, alignItems: 'center', paddingVertical: 4 },
  mileageNum:     { color: ACCENT, fontSize: 22, fontWeight: '800' },
  mileageLbl:     { color: '#2a4a5a', fontSize: 10, marginTop: 2 },
  mileageDivider: { width: 1, height: 36, backgroundColor: BORDER },

  statusText: { textAlign: 'center', fontSize: 11, letterSpacing: 0.5, marginBottom: 10 },
  logText:    { color: '#1a3040', fontSize: 11, marginBottom: 3 },
  logTextNew: { color: '#3a7080' },

  backBtn:  { position: 'absolute', top: 54, left: 20, zIndex: 10 },
  backText: { color: ACCENT, fontSize: 16 },

  pinTitle: { color: '#fff', fontSize: 20, fontWeight: '700', letterSpacing: 2, marginBottom: 36, marginTop: 140 },
  pinDots:  { flexDirection: 'row', gap: 18, marginBottom: 50 },
  pinDot:     { width: 16, height: 16, borderRadius: 8, borderWidth: 2, borderColor: '#2a4a5a' },
  pinDotFill: { backgroundColor: ACCENT, borderColor: ACCENT },
  keypad:   { flexDirection: 'row', flexWrap: 'wrap', gap: 14, justifyContent: 'center', width: 260 },
  key:      { width: 72, height: 72, borderRadius: 36, backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, alignItems: 'center', justifyContent: 'center' },
  keyText:  { color: '#fff', fontSize: 26, fontWeight: '300' },

  settingsTitle: { color: '#fff', fontSize: 18, fontWeight: '800', letterSpacing: 3, marginBottom: 20, marginTop: 20 },
  settingsInput: { color: '#7ab0c0', fontSize: 13, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: BORDER },
  hint:          { color: '#2a4a5a', fontSize: 11, marginBottom: 12, lineHeight: 16 },
  outlineBtn:    { paddingVertical: 10, paddingHorizontal: 18, borderRadius: 10, borderWidth: 1, borderColor: BORDER, alignSelf: 'flex-start' },
  outlineBtnText:{ color: ACCENT, fontSize: 13 },

  bigKm:  { color: ACCENT, fontSize: 42, fontWeight: '800', marginTop: 4 },
  kmUnit: { color: '#3a7080', fontSize: 20, fontWeight: '400' },
});
