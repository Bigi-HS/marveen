#!/usr/bin/env python3
"""Intervals.icu free personal API -> noa.db health_data table.
Nightly + intraday, UNCONDITIONALLY re-pulls a trailing WINDOW_DAYS window on
every run; only days OLDER than the window are skipped once stored.

Why the whole window, not just missing/incomplete days (card HEALTH-REFETCH):
intervals.icu ENRICHES a day's wellness for 1-2+ days after it first appears as
the tracker syncs late -- a morning partial (e.g. steps=29, hrv=NULL, sleep=0h)
is later replaced upstream by the full day (steps=2072, hrv=85, sleep=8.5h with
deep/rem/light stages). The old "skip any day that already has a row" froze that
morning partial forever, and even a "re-fetch only if a core field is NULL"
heuristic misses it -- steps=29 is non-NULL, so the row looks "complete" while the
real value is 2072. So within the trailing window we re-pull FULL wellness (steps,
sleep incl. stages, restingHR, HRV, SpO2) AND activities every run via the
idempotent INSERT OR REPLACE upsert, overwriting whatever partial landed earlier.

Chad SEC conditions (card 09d0ff28, CONDITIONAL PASS):
  C1. Credentials from store/.intervals-config (chmod 0600) -- NEVER .env.
  C2. GET-only. POST/PUT/DELETE FORBIDDEN -- this fetcher only reads personal data.
  C3. GPS/coordinate fields stripped from activities before storage.
      Hibiki queries use explicit column lists (never SELECT *).
"""
import argparse, configparser, json, os, sqlite3, urllib.error, urllib.request
from base64 import b64encode
from datetime import date, timedelta

ROOT    = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONF    = os.path.join(ROOT, 'store/.intervals-config')
DB_PATH = os.path.join(ROOT, 'store/noa.db')
BASE    = 'https://intervals.icu/api/v1'

# Trailing window (days) that is re-pulled IN FULL on every run, regardless of
# whether a row already exists. intervals.icu keeps enriching a day's wellness
# (sleep stages, full-day steps, HRV) for 1-2+ days after it first appears, so a
# day is only safe to "freeze" (skip once stored) once it has fallen out of this
# window. Default 7; must be >= 1.
WINDOW_DAYS = 7

# C3 -- fields stripped from every activity object before any processing or storage.
# Intervals.icu may include map/polyline/latlng/streams in activity JSON.
# stream_types is a metadata list of available stream names (e.g. ["latlng","polyline"]);
# it contains GPS labels as string values, not coords -- drop it entirely (not needed).
GPS_KEYS = frozenset({
    'latlng', 'lat_lng', 'start_latlng', 'end_latlng',
    'polyline', 'map', 'coordinates', 'coordinate',
    'gps', 'gps_data', 'streams', 'stream_types',
    'altitude', 'altitude_smooth',
    'track', 'route',
})


def _load_credentials():
    """C1: read from store/.intervals-config only. Never from os.environ."""
    cfg = configparser.ConfigParser()
    cfg.read(CONF)
    sec = 'intervals'
    if not cfg.has_section(sec):
        raise RuntimeError(
            f"Missing [{sec}] section in {CONF}.\n"
            "Copy store/.intervals-config.template to store/.intervals-config "
            "and fill in athlete_id + api_key."
        )
    athlete_id = cfg.get(sec, 'athlete_id', fallback='')
    api_key    = cfg.get(sec, 'api_key',    fallback='')
    if not athlete_id or athlete_id.startswith('<') or not api_key or api_key.startswith('<'):
        raise RuntimeError(
            f"Placeholder values still in {CONF} -- fill in real credentials first."
        )
    return athlete_id, api_key


def _auth_header(api_key: str) -> dict:
    # Intervals.icu Basic Auth: username="API_KEY" (literal), password=<your api key>.
    # User-Agent is REQUIRED: default python-urllib UA is blocked by Cloudflare (error 1010).
    token = b64encode(f'API_KEY:{api_key}'.encode()).decode()
    return {'Authorization': f'Basic {token}', 'Accept': 'application/json',
            'User-Agent': 'NoA-Fleet-HealthConnector/1.0 (intervals.icu API client)'}


def _get(url: str, headers: dict) -> object:
    """C2: GET requests only. POST/PUT/DELETE/PATCH are FORBIDDEN in this fetcher."""
    req = urllib.request.Request(url, headers=headers, method='GET')
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())


def _strip_gps(obj: object) -> object:
    """C3: recursively remove GPS/coordinate fields from any JSON structure."""
    if isinstance(obj, dict):
        return {k: _strip_gps(v) for k, v in obj.items()
                if k.lower() not in GPS_KEYS}
    if isinstance(obj, list):
        return [_strip_gps(item) for item in obj]
    return obj


def _fetch_wellness(athlete_id: str, hdrs: dict, d: str) -> dict:
    url = f'{BASE}/athlete/{athlete_id}/wellness/{d}'
    return _get(url, hdrs)


def _fetch_activities(athlete_id: str, hdrs: dict, d: str) -> list:
    url = f'{BASE}/athlete/{athlete_id}/activities?oldest={d}&newest={d}'
    result = _get(url, hdrs)
    acts = result if isinstance(result, list) else []
    # C3: strip GPS from every activity before anything else touches the data
    return [_strip_gps(a) for a in acts]


def _upsert(cur: sqlite3.Cursor, d: str, w: dict, acts: list):
    # Preserve manual overrides: if a day was hand-corrected (source LIKE
    # 'manual%', e.g. Boss "I wasn't wearing the watch, call it 7.5h"), the
    # trailing-window re-pull must NOT clobber it back to the (null) upstream
    # value. intervals.icu has no data for those days anyway. Card HEALTH-MANUAL.
    existing = cur.execute(
        "SELECT source FROM health_data WHERE date = ?", (d,)
    ).fetchone()
    if existing and existing[0] and str(existing[0]).startswith('manual'):
        return
    sleep_secs = w.get('sleepSecs') or 0
    workouts   = [
        {
            'type':       a.get('type'),
            'duration_s': a.get('moving_time') or a.get('elapsed_time'),
            'calories':   a.get('calories'),
            'distance_m': a.get('distance'),
            'name':       a.get('name'),
        }
        for a in acts if a.get('type')
    ]
    # raw_activities already has GPS stripped (done in _fetch_activities)
    cur.execute("""
        INSERT OR REPLACE INTO health_data
            (date, steps, active_calories, distance_m,
             sleep_hours, sleep_deep_min, sleep_rem_min, sleep_light_min,
             resting_hr, hrv, spo2, readiness, stress, weight_kg,
             workout_count, workouts_json, raw_wellness, raw_activities)
        VALUES (?,?,?,?, ?,?,?,?, ?,?,?,?,?,?, ?,?,?,?)
    """, (
        d,
        w.get('steps'),
        w.get('activeCalories'),
        w.get('distance'),
        sleep_secs / 3600 if sleep_secs else None,
        (w.get('sleepDeepSecs')  or 0) // 60 or None,
        (w.get('sleepRemSecs')   or 0) // 60 or None,
        (w.get('sleepLightSecs') or 0) // 60 or None,
        w.get('restingHR'),
        w.get('hrv'),
        w.get('spO2'),
        w.get('readiness'),
        w.get('stress'),
        w.get('weight'),
        len(acts),
        json.dumps(workouts),
        json.dumps(w),
        json.dumps(acts),
    ))


def _date_range(today: date, since: date | None, days: int) -> list[str]:
    """Return ISO dates oldest-first from since (or today-days+1) through today."""
    start = since if since is not None else (today - timedelta(days=days - 1))
    n = (today - start).days + 1
    return [(start + timedelta(days=i)).isoformat() for i in range(n)]


def _window_start(today: date, window_days: int = WINDOW_DAYS) -> date:
    """Oldest day still inside the trailing re-pull window (inclusive)."""
    return today - timedelta(days=window_days - 1)


def _should_refetch(d: str, today: date, row_exists: bool,
                    window_days: int = WINDOW_DAYS) -> bool:
    """Decide whether day `d` must be (re-)fetched this run.

    Every day inside the trailing window is re-pulled UNCONDITIONALLY, even if a
    row already exists -- intervals.icu enriches the day for 1-2+ more days and the
    idempotent upsert overwrites the earlier partial. Only a day OLDER than the
    window keeps the skip-existing-row optimization (re-fetch only if truly
    missing). `d` must be an ISO date string inside the current fetch range.
    """
    day = date.fromisoformat(d)
    if day >= _window_start(today, window_days):
        return True            # inside trailing window -> always re-pull
    return not row_exists        # older than window -> fetch only if missing


def run(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Fetch Intervals.icu wellness/activity data into noa.db health_data."
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        '--since', metavar='YYYY-MM-DD',
        help='fetch from this date through today (backfill mode)',
    )
    group.add_argument(
        '--days', type=int, default=WINDOW_DAYS,
        help=f'fetch last N days (default: {WINDOW_DAYS}, the trailing re-pull window)',
    )
    args = parser.parse_args(argv)

    if args.days < 1:
        parser.error(f"--days must be >= 1, got: {args.days}")

    today = date.today()
    if args.since:
        try:
            since = date.fromisoformat(args.since)
        except ValueError:
            parser.error(f"--since must be YYYY-MM-DD, got: {args.since}")
        if since > today:
            parser.error(f"--since {since} is in the future")
        dates = _date_range(today, since, args.days)
    else:
        dates = _date_range(today, None, args.days)

    athlete_id, api_key = _load_credentials()
    hdrs = _auth_header(api_key)

    conn = sqlite3.connect(DB_PATH)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    cur  = conn.cursor()

    fetched, skipped, errors = 0, 0, 0
    for d in dates:
        cur.execute("SELECT 1 FROM health_data WHERE date=?", (d,))
        row_exists = cur.fetchone() is not None
        # Re-pull the whole trailing window every run (late upstream enrichment);
        # only days OLDER than the window keep the skip-existing optimization.
        if not _should_refetch(d, today, row_exists):
            skipped += 1
            continue  # older than the window and already stored -> frozen
        try:
            w    = _fetch_wellness(athlete_id, hdrs, d)
            acts = _fetch_activities(athlete_id, hdrs, d)
            _upsert(cur, d, w, acts)
            fetched += 1
            print(f"OK   {d}: steps={w.get('steps')}, HR={w.get('restingHR')}, "
                  f"HRV={w.get('hrv')}, sleep={round((w.get('sleepSecs') or 0)/3600, 1)}h, "
                  f"workouts={len(acts)}")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                skipped += 1
                print(f"SKIP {d}: no data yet (404)")
            else:
                errors += 1
                print(f"ERR  {d}: HTTP {e.code}")
        except Exception as e:
            errors += 1
            print(f"ERR  {d}: {e}")

    conn.commit()
    conn.close()
    print(f"\nSummary: fetched={fetched}, skipped={skipped}, errors={errors} "
          f"(range: {dates[0]} .. {dates[-1]}, {len(dates)} days)")


if __name__ == '__main__':
    run()
