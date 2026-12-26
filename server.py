#!/usr/bin/env python3
"""
TCG Card Scanner - local server.

Runs on your own computer (Python 3.9+, standard library only - nothing to pip install).
  * Serves the webcam scanner page at http://localhost:8765
  * Matches the text read off a card against TCGplayer's catalog
      - Pokemon (English + Japanese), Digimon and One Piece: TCGplayer catalog mirrored daily by tcgcsv.com
      - Magic: The Gathering: Scryfall (free) for card lookup, which links each card to its TCGplayer product
  * Looks up TCGplayer Market Price (tcgcsv.com mirror of TCGplayer prices, refreshed daily);
    the page scales it by condition (editable percentages)
  * Appends confirmed cards to your Google Sheet (through a small Apps Script web app) and to data/collection.csv
"""
import base64
import binascii
import csv
import difflib
import json
import os
import re
import secrets
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Raised whenever the page and the server change together. The page compares it with its own number, so a
# scanner window left running from before an update is noticed instead of failing with "not found".
APP_BUILD = 11

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
DATA = os.path.join(ROOT, "data")
APPS_SCRIPT_TEMPLATE = os.path.join(ROOT, "google-apps-script", "Code.gs")
CONFIG_PATH = os.path.join(DATA, "config.json")
CSV_PATH = os.path.join(DATA, "collection.csv")
POKEMON_INDEX_PATH = os.path.join(DATA, "pokemon_index.json")
DIGIMON_INDEX_PATH = os.path.join(DATA, "digimon_index.json")
ONEPIECE_INDEX_PATH = os.path.join(DATA, "onepiece_index.json")
MTG_NAMES_PATH = os.path.join(DATA, "mtg_names.json")
MTG_ALT_NAMES_PATH = os.path.join(DATA, "mtg_alt_names.json")
MTG_SETS_PATH = os.path.join(DATA, "mtg_sets_v2.json")
# Scryfall set types that are regular releases; everything else (Secret Lair, The List, promos…) sorts after them.
MTG_MAIN_SET_TYPES = {"core", "expansion", "masters", "commander", "draft_innovation", "starter", "duel_deck", "planechase", "archenemy"}

PORT = int(os.environ.get("TCG_SCANNER_PORT", "8765"))
USER_AGENT = "TCGCardScanner/1.0 (personal collection tool)"
TCGCSV = "https://tcgcsv.com/tcgplayer"
SCRYFALL = "https://api.scryfall.com"
MANAPOOL = "https://manapool.com/api/v1/products/singles"
POKEMON_CATEGORIES = {3: "English", 85: "Japanese"}
MTG_CATEGORY = 1
DAY = 24 * 3600
PRICE_TTL = 6 * 3600

os.makedirs(DATA, exist_ok=True)


def log(*args):
    print(time.strftime("[%H:%M:%S]"), *args, flush=True)


# --------------------------------------------------------------------------- HTTP helpers

# Scryfall allows 2 card searches a second and 10 of its other requests. Going over that blocks us for 30 seconds.
_scryfall_lock = threading.Lock()
_scryfall_next = {"search": 0.0, "other": 0.0}


def scryfall_turn(url):
    kind, gap = ("search", 0.55) if "/cards/search" in url else ("other", 0.11)
    with _scryfall_lock:
        at = max(time.time(), _scryfall_next[kind])
        _scryfall_next[kind] = at + gap
    time.sleep(max(0.0, at - time.time()))


def http_get_json(url, timeout=30, retries=3):
    last_err = None
    for attempt in range(retries):
        if url.startswith(SCRYFALL):
            scryfall_turn(url)
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise
            last_err = e
            if e.code == 429 and url.startswith(SCRYFALL):
                log("Scryfall asked for a break: trying again in 30 seconds.")
                with _scryfall_lock:
                    for kind in _scryfall_next:
                        _scryfall_next[kind] = max(_scryfall_next[kind], time.time() + 31)
                continue
            wait = str(e.headers.get("Retry-After") or "")
            if e.code == 429 and wait.isdigit():
                time.sleep(min(int(wait) + 1, 60))
                continue
        except (urllib.error.URLError, TimeoutError, ConnectionError, json.JSONDecodeError) as e:
            last_err = e
        time.sleep(1.5 * (attempt + 1))
    raise last_err


def http_post_json(url, body, timeout=45):
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url, data=data, method="POST",
        headers={"User-Agent": USER_AGENT, "Content-Type": "application/json", "Accept": "application/json"},
    )
    # Apps Script answers a POST with a redirect; urllib follows it as a GET, which returns the script's output.
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", errors="replace")
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        snippet = re.sub(r"<[^>]+>", " ", raw)
        snippet = re.sub(r"\s+", " ", snippet).strip()[:300]
        raise RuntimeError("Google returned a page instead of a result: " + snippet)


def date_num(s):
    """'2024-03-22' -> 20240322 (0 when missing), for sorting newest first."""
    digits = re.sub(r"\D", "", s or "")[:8]
    return int(digits) if digits else 0


def load_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return default


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    retry_locked(lambda: os.replace(tmp, path))


def retry_locked(fn, tries=12, wait=0.1):
    """Run a file operation again if the file is briefly locked (OneDrive syncing it, a virus scan)."""
    for k in range(tries):
        try:
            return fn()
        except PermissionError:
            if k == tries - 1:
                raise
            time.sleep(wait)


# --------------------------------------------------------------------------- text matching

def norm(s):
    s = unicodedata.normalize("NFKD", s or "")
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.lower().replace("’", "'").replace("'", "")
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return s.strip()


def trigrams(s):
    s = f"  {s} "
    return {s[i:i + 3] for i in range(len(s) - 2)}


def best_span_ratio(query, cand):
    """Similarity of cand to the best-matching run of words inside query (OCR lines carry extra junk)."""
    words = query.split()
    sm = difflib.SequenceMatcher(None, "", cand)
    sm.set_seq1(query)
    best = sm.ratio()
    target = len(cand.split())
    for size in range(max(1, target - 1), min(len(words), target + 2) + 1):
        for i in range(0, len(words) - size + 1):
            span = " ".join(words[i:i + size])
            if span == query:
                continue
            # a partial-line match counts slightly less than a whole-line match,
            # so "Charizard ex" beats "Charizard" when the line reads "Charizard ex"
            sm.set_seq1(span)
            # (the quick ratios are never too low, so most spans need no full comparison)
            if sm.real_quick_ratio() * 0.97 > best and sm.quick_ratio() * 0.97 > best:
                best = max(best, sm.ratio() * 0.97)
    return best


class NameMatcher:
    def __init__(self, names):
        self.display = []
        self.normed = []
        seen = set()
        for n in names:
            k = norm(n)
            if len(k) < 2 or k in seen:
                continue
            seen.add(k)
            self.display.append(n)
            self.normed.append(k)
        self.grams = defaultdict(list)
        for i, k in enumerate(self.normed):
            for g in trigrams(k):
                self.grams[g].append(i)

    def match(self, text, limit=5):
        q = norm(text)
        if len(q.replace(" ", "")) < 3:
            return []
        counts = Counter()
        for g in trigrams(q):
            ids = self.grams.get(g)
            if ids:
                counts.update(ids)
        pool = [i for i, _ in counts.most_common(80)]
        scored = []
        for i in pool:
            cand = self.normed[i]
            r = best_span_ratio(q, cand)
            # Very short names (e.g. "V.A.T.S.", "Opt") match blurry junk too easily.
            letters = len(cand.replace(" ", ""))
            if letters <= 4:
                r *= 0.82
            elif letters == 5:
                r *= 0.9
            scored.append((r, self.display[i]))
        scored.sort(key=lambda x: -x[0])
        return [(name, round(score, 3)) for score, name in scored[:limit]]

    def match_lines(self, lines, limit=5, size_weight=0.1):
        """lines: [{'text':..., 'h': pixel height}] from OCR. Bigger text is more likely the card name."""
        results = {}
        if not lines:
            return []
        max_h = max((ln.get("h") or 0) for ln in lines) or 1
        for ln in lines:
            text = ln.get("text") or ""
            # (OCR confidence is not used: Tesseract often gives a correct short name like "Iono" 0%.)
            weight = 1 - size_weight + size_weight * ((ln.get("h") or 0) / max_h)
            for name, score in self.match(text, limit=limit):
                s = score * weight
                if s > results.get(name, 0):
                    results[name] = s
        # also try the whole region as one line, in case OCR split the name
        # (the first 40 words: more than that is junk, and slow)
        joined = " ".join(" ".join(ln.get("text") or "" for ln in lines).split()[:40])
        for name, score in self.match(joined, limit=limit):
            s = score * 0.95
            if s > results.get(name, 0):
                results[name] = s
        return sorted(((n, round(s, 3)) for n, s in results.items()), key=lambda x: -x[1])[:limit]


# --------------------------------------------------------------------------- Pokemon (TCGplayer catalog via tcgcsv)

def num_key(numstr):
    """'007/165' -> ('7', '165'); 'TG05/TG30' -> ('TG5', 'TG30'); 'SWSH050' -> ('SWSH50', '')."""
    s = (numstr or "").upper().replace(" ", "")
    parts = s.split("/", 1)

    def clean(p):
        m = re.match(r"^([A-Z]*)0*(\d+)([A-Z]*)$", p)
        return f"{m.group(1)}{m.group(2)}{m.group(3)}" if m else p

    return clean(parts[0]), (clean(parts[1]) if len(parts) > 1 else "")


def base_name(product_name):
    s = re.sub(r"\s*\([^)]*\)", "", product_name)
    s = re.sub(r"\s+-\s+[A-Za-z]{0,5}\d+[a-z]?(/[A-Za-z]{0,5}\d+)?\s*$", "", s)
    return s.strip()


def display_name(product_name):
    """'Pikachu - 025/165 (Pokemon Together)' -> 'Pikachu (Pokemon Together)' (the number has its own column)."""
    return re.sub(r"\s+-\s+[A-Za-z]{0,5}\d+[a-z]?(/[A-Za-z]{0,5}\d+)?(?=\s*(\(|$))", "", product_name).strip()


# Groups that mostly hold re-releases or stamped variants of cards from a main set.
MINOR_GROUP = re.compile(
    r"Miscellaneous|Prize Pack|Battle Academy|Blister|Trick or Trade|McDonald|League|Championship|"
    r"Trainer Kit|Deck|Calendar|Jumbo|Classic Collection|Vending|Best of", re.I)

# Version 2 of the saved Pokémon index also stores each card's type (energy type / trainer kind) and stage.
POKEMON_INDEX_VERSION = 2
POKEMON_ENERGY_TYPES = ("Grass", "Fire", "Water", "Lightning", "Psychic", "Fighting", "Darkness", "Metal",
                        "Fairy", "Dragon", "Colorless")
POKEMON_TRAINER_KINDS = {"Supporter": "Supporter", "Item": "Item", "Stadium": "Stadium", "Tool": "Pokémon Tool",
                         "Pokemon Tool": "Pokémon Tool", "Technical Machine": "Technical Machine", "Trainer": ""}
POKEMON_ENERGY_KINDS = {"Basic Energy": "Basic", "Special Energy": "Special", "Energy": ""}
MTG_COLOR_ORDER = "WUBRG"


def pokemon_details(ptype, stage, name):
    """Deck-building columns for a Pokémon card: its energy type stands in for color identity."""
    ptype, stage = (ptype or "").strip(), (stage or "").strip()
    out = {"colorIdentity": "", "cardType": "", "subtype": "", "manaValue": ""}
    if ptype in POKEMON_TRAINER_KINDS:
        out.update(cardType="Trainer", subtype=POKEMON_TRAINER_KINDS[ptype])
    elif ptype in POKEMON_ENERGY_KINDS:
        m = re.search("|".join(POKEMON_ENERGY_TYPES), name or "")
        out.update(cardType="Energy", subtype=POKEMON_ENERGY_KINDS[ptype],
                   colorIdentity=m.group(0) if m and ptype == "Basic Energy" else "")
    elif stage or any(t in ptype for t in POKEMON_ENERGY_TYPES):
        out.update(cardType="Pokémon", subtype=stage, colorIdentity=ptype)
    return out


def mtg_details(card):
    """Deck-building columns for a Magic card, from Scryfall: color identity in WUBRG order ("C" when colorless),
    the type line split into card type and subtype (faces joined with " // "), and mana value."""
    ci = "".join(c for c in MTG_COLOR_ORDER if c in (card.get("color_identity") or [])) or "C"
    types, subs = [], []
    for face in (card.get("type_line") or "").split(" // "):
        t, _, s = face.partition(" — ")
        types.append(t.strip())
        subs.append(s.strip())
    card_type = " // ".join(types) if len(set(types)) > 1 else (types[0] if types else "")
    subtype = " // ".join(subs) if len(set(subs)) > 1 else (subs[0] if subs else "")
    cmc = card.get("cmc")
    if cmc is None and card.get("card_faces"):
        cmc = card["card_faces"][0].get("cmc")
    mv = "" if cmc is None else (str(int(cmc)) if float(cmc).is_integer() else str(cmc))
    return {"colorIdentity": ci, "cardType": card_type, "subtype": subtype, "manaValue": mv}


def really_read(name, sim):
    """Was this name read off the card, rather than found in junk? Short names turn up in junk more easily."""
    return sim >= (0.85 if len(norm(name).replace(" ", "")) > 6 else 0.92)


def longer_name(names):
    """A line that says "Snow-Covered Wastes" also contains "Wastes", which often fits a little better because there is
    less to misread. If the longer name fits well too, it is the right one."""
    if names:
        short, sim = norm(names[0][0]), names[0][1]
        for i, (name, s) in enumerate(names[1:], 1):
            if (s >= 0.88 and s > sim - 0.08 or s >= 0.8 and s > sim - 0.04) and f" {short} " in f" {norm(name)} ":
                return [names[i]] + names[:i] + names[i + 1:]
    return names


def how_sure(trust, sure, exact):
    """Tells the page how well a reading fits. It tries the card upside down unless `sure`, and takes a closer look at
    the small print unless `exact`. `trust` is for comparing two readings of one card."""
    return {"trust": round(trust, 3), "sure": bool(sure), "exact": bool(sure and exact)}


class CatalogIndex:
    """One game's card list from TCGplayer's catalog. It is downloaded on the first start and kept in data/;
    after that, only new or changed sets are downloaded (checked once a day)."""
    label = ""              # name shown to the user
    path = ""               # where the list is saved
    version = 1
    old_versions = ()       # older saved formats that still work while the new one downloads
    categories = {}         # TCGplayer category id -> language
    download_lock = threading.Lock()  # one game at a time, to go easy on tcgcsv.com (a free service)

    def __init__(self):
        self.state = "loading"
        self.message = f"Loading {self.label} card list…"
        self.progress = [0, 0]
        self.cards = []          # dicts
        self.groups = {}         # gid -> group info
        self.matcher = None
        self.lock = threading.Lock()

    def start(self):
        threading.Thread(target=self._load_or_build, daemon=True).start()

    def _entry(self, p, ext):
        """What to save for one product (a list), or None for sealed products. ext: TCGplayer's card details."""
        raise NotImplementedError

    def _activate(self, data):
        raise NotImplementedError

    def _load_or_build(self):
        try:
            data = load_json(self.path)
            usable = data if data and data.get("version") == self.version else None
            if usable or (data and data.get("version") in self.old_versions):
                self._activate(data)
                if usable and time.time() - data.get("built", 0) < DAY:
                    return
            with CatalogIndex.download_lock:
                data = self._build(usable)
            self._activate(data)
        except Exception as e:  # noqa: BLE001
            log(f"{self.label} card list error:", repr(e))
            if self.cards:
                self.state = "ready"
                self.message = f"Using the saved {self.label} card list (refresh failed: {e})"
            else:
                self.state = "error"
                self.message = f"Could not download the {self.label} card list: {e}. Check your internet connection and restart."

    def _build(self, old):
        old_groups = (old or {}).get("groups", {})
        groups = {}
        todo = []
        for cat in self.categories:
            res = http_get_json(f"{TCGCSV}/{cat}/groups")["results"]
            for g in res:
                key = str(g["groupId"])
                info = {
                    "cat": cat, "name": g["name"], "abbr": g.get("abbreviation") or "",
                    "pub": (g.get("publishedOn") or "")[:10], "mod": g.get("modifiedOn") or "",
                }
                prev = old_groups.get(key)
                if prev and prev.get("mod") == info["mod"] and "cards" in prev:
                    info["cards"] = prev["cards"]
                else:
                    todo.append(key)
                groups[key] = info
        if not todo and old:
            old["built"] = time.time()
            save_json(self.path, old)
            return old
        if self.state != "ready":
            self.state = "building"
        self.progress = [0, len(todo)]
        self.message = f"Downloading the {self.label} card list: 0/{len(todo)} sets"
        log(f"{self.label}: downloading {len(todo)} sets from tcgcsv.com")

        def fetch(key):
            g = groups[key]
            res = http_get_json(f"{TCGCSV}/{g['cat']}/{key}/products")["results"]
            cards = []
            for p in res:
                ext = {e.get("name"): e.get("value") for e in p.get("extendedData") or []}
                entry = self._entry(p, ext)
                if entry:
                    cards.append(entry)
            return key, cards

        done = 0
        with ThreadPoolExecutor(max_workers=6) as pool:
            futures = [pool.submit(fetch, k) for k in todo]
            for fut in as_completed(futures):
                try:
                    key, cards = fut.result()
                    groups[key]["cards"] = cards
                except Exception as e:  # noqa: BLE001
                    log("  set download failed:", repr(e))
                done += 1
                self.progress = [done, len(todo)]
                if self.state != "ready":
                    self.message = f"Downloading the {self.label} card list: {done}/{len(todo)} sets"
        for key, g in groups.items():
            if "cards" not in g:  # this set's download failed: keep what we had, and try it again next time
                g["cards"] = old_groups.get(key, {}).get("cards", [])
                g["mod"] = ""
        data = {"version": self.version, "built": time.time(), "groups": groups}
        save_json(self.path, data)
        log(f"{self.label} card list saved")
        return data

    def _pub(self, i):
        return date_num(self.groups[self.cards[i]["gid"]]["pub"])

    @staticmethod
    def _links(pid):
        return {"image": f"https://tcgplayer-cdn.tcgplayer.com/product/{pid}_400w.jpg",
                "url": f"https://www.tcgplayer.com/product/{pid}"}


class PokemonIndex(CatalogIndex):
    label = "Pokémon"
    path = POKEMON_INDEX_PATH
    version = POKEMON_INDEX_VERSION
    old_versions = (1,)  # without card type and stage
    categories = POKEMON_CATEGORIES

    def __init__(self):
        super().__init__()
        self.by_num = defaultdict(list)
        self.by_numerator = defaultdict(list)
        self.by_base = defaultdict(list)
        self.abbr_en = {}
        self.abbr_jp = {}

    def _entry(self, p, ext):
        number = ext.get("Number") or ""
        rarity = ext.get("Rarity") or ""
        if not number and not rarity:
            return None  # sealed product, not a single card
        ptype = ext.get("Card Type") or ext.get("CardType") or ""   # "Fire", "Supporter", "Basic Energy"…
        return [p["productId"], p["name"], number, rarity, ptype, ext.get("Stage") or ""]

    def _activate(self, data):
        cards, by_num, by_numerator, by_base = [], defaultdict(list), defaultdict(list), defaultdict(list)
        abbr_en, abbr_jp = {}, {}
        groups = {}
        for key, g in data["groups"].items():
            gid = int(key)
            groups[gid] = {"cat": g["cat"], "name": g["name"], "abbr": g["abbr"], "pub": g["pub"],
                           "minor": bool(MINOR_GROUP.search(g["name"]))}
            if g["abbr"] and len(g["abbr"]) >= 2:
                (abbr_en if g["cat"] == 3 else abbr_jp).setdefault(g["abbr"].lower(), []).append(gid)
            for entry in g.get("cards", []):
                pid, name, number, rarity = entry[:4]
                ptype, stage = (entry[4], entry[5]) if len(entry) >= 6 else ("", "")
                c = {
                    "cat": g["cat"], "gid": gid, "pid": pid, "product": name, "name": display_name(name),
                    "base": base_name(name), "number": number, "rarity": rarity, "ptype": ptype, "stage": stage,
                }
                i = len(cards)
                cards.append(c)
                if number:
                    a, b = num_key(number)
                    by_num[(a, b)].append(i)
                    by_numerator[a].append(i)
                by_base[norm(c["base"])].append(i)
        matcher = NameMatcher(c["base"] for c in cards)
        with self.lock:
            self.cards, self.groups = cards, groups
            self.by_num, self.by_numerator, self.by_base = by_num, by_numerator, by_base
            self.abbr_en, self.abbr_jp = abbr_en, abbr_jp
            self.matcher = matcher
            self.state = "ready"
            self.message = f"{len(cards):,} {self.label} cards loaded"
        log(f"{self.label} ready: {len(cards)} cards in {len(groups)} sets")

    # ---- parsing OCR text from the bottom of the card
    def parse_bottom(self, texts):
        numbers, set_codes, lang = [], [], None
        for text in texts:
            t = text.replace("\n", " ")
            for m in re.finditer(r"([A-Za-z]{0,4}[0-9OoIlSB|]{1,3}[a-z]?)\s*[/7]\s*([A-Za-z]{0,4}[0-9OoIlSB|]{1,3})", t):
                for a, b in self._number_variants(m.group(1), m.group(2)):
                    if (a, b) in self.by_num and (a, b) not in numbers:
                        numbers.append((a, b))
            for m in re.finditer(r"\b(SWSH|SVP|SV|SM|XY|BW|HGSS|DP|SH)\s?-?\s?([0-9OoIl]{1,3})\b", t, re.I):
                digits = self._fix_digits(m.group(2))
                key = (m.group(1).upper() + str(int(digits)), "") if digits.isdigit() else None
                if key and key in self.by_num and key not in numbers:
                    numbers.append(key)
            for tok in re.findall(r"\b([A-Za-z0-9]{2,5})\b", t):
                if tok.upper() in ("EN", "PR", "POP", "CL", "PP", "HP"):
                    continue
                if tok.isupper() and tok.lower() in self.abbr_en and len(tok) >= 3:
                    set_codes.append(("en", tok.lower()))
                elif tok.lower() in self.abbr_jp and re.search(r"\d", tok):
                    set_codes.append(("jp", tok.lower()))
            if re.search(r"\b(EN)\b", t):
                lang = lang or "English"
            for code, name in (("DE", "German"), ("FR", "French"), ("IT", "Italian"), ("ES", "Spanish"), ("PT", "Portuguese")):
                if re.search(rf"\b[A-Z]{{3}}\s+{code}\b", t):
                    lang = lang or name
        return numbers, set_codes, lang

    @staticmethod
    def _fix_digits(s):
        return s.translate(str.maketrans({"O": "0", "o": "0", "I": "1", "l": "1", "|": "1", "S": "5", "B": "8"}))

    def _number_variants(self, a, b):
        out = []
        for x in {a, self._fix_digits(a)}:
            for y in {b, self._fix_digits(b)}:
                out.append(num_key(f"{x}/{y}"))
        # OCR sometimes reads the leading zero as a letter: 'O25/165' -> '25/165'
        m = re.match(r"^[A-Za-z]+(\d+)$", a)
        if m:
            out.append(num_key(f"{m.group(1)}/{self._fix_digits(b)}"))
        return out

    # ---- candidate search
    def identify(self, top_lines, bottom_texts, prefer_lang=None, blurry=False):
        if self.state not in ("ready",) and not self.cards:
            return {"error": self.message}
        with self.lock:
            numbers, set_codes, lang = self.parse_bottom(bottom_texts)
            names = self.matcher.match_lines(top_lines, limit=6) if top_lines else []
            scores = defaultdict(float)
            reasons = defaultdict(list)
            for a, b in numbers:
                for i in self.by_num.get((a, b), []):
                    scores[i] += 0.8
                    reasons[i].append("number")
            name_sim = {}
            # A blurry scan turns text into look-alike junk ("Phache"), so only trust near-exact names then.
            min_sim = 0.8 if blurry else 0.6
            for name, sim in names:
                if sim < min_sim:
                    continue
                for i in self.by_base.get(norm(name), []):
                    name_sim[i] = max(name_sim.get(i, 0), sim)
            for i, sim in name_sim.items():
                scores[i] += sim
                reasons[i].append("name")
                # an English name read cleanly off the card means it's probably an English card
                if sim >= 0.8 and self.cards[i]["cat"] == 3 and prefer_lang != "Japanese":
                    scores[i] += 0.1
            codes = {c for _, c in set_codes}
            # The set code is tiny white-on-black text that OCR often half-reads ("MEW" -> "EW").
            # Among cards that already match the number, accept a close-enough token.
            # Tokens need a letter: a bare number (an attack cost, "30") must not pass for a code like "30C".
            tokens = {t.lower() for text in bottom_texts for t in re.findall(r"[A-Za-z0-9]{2,5}", text)
                      if re.search(r"[A-Za-z]", t)}
            for i in list(scores):
                c = self.cards[i]
                g = self.groups[c["gid"]]
                abbr = (g["abbr"] or "").lower()
                if abbr and abbr in codes:
                    scores[i] += 0.5
                    reasons[i].append("set")
                elif abbr and len(abbr) >= 3 and "number" in reasons[i] and any(
                        difflib.SequenceMatcher(None, abbr, t).ratio() >= 0.75 for t in tokens):
                    scores[i] += 0.3
                    reasons[i].append("set~")
                # Prefer the main-set printing over stamped/promo re-releases when nothing else separates them.
                if g["minor"]:
                    scores[i] -= 0.25
                if "(" in c["name"]:
                    scores[i] -= 0.15
            # Partial number reads still help narrow down cards that matched by name:
            # the numerator alone ('25' of '25/16S'), or the set total alone ('102' of '4/102' read as 'W102').
            if name_sim:
                numerators = {a for a, _b in numbers}
                totals = {str(int(t)) for text in bottom_texts for t in re.findall(r"(?<![\d.,])(\d{2,3})(?![\d.,])", text)}
                # '4/102' read with the slash missing -> '4102': try every split of short digit runs
                joined = set()
                for text in bottom_texts:
                    for run in re.findall(r"(?<![\d.,])(\d{3,6})(?![\d.,])", text):
                        for k in range(1, len(run) - 1):
                            joined.add(num_key(f"{run[:k]}/{run[k:]}"))
                for i in name_sim:
                    if "number" in reasons[i] or not self.cards[i]["number"]:
                        continue
                    a, b = num_key(self.cards[i]["number"])
                    if (a, b) in joined:
                        scores[i] += 0.6
                        reasons[i].append("number~")
                    elif a in numerators:
                        scores[i] += 0.3
                        reasons[i].append("numerator")
                    elif b and b in totals:
                        scores[i] += 0.2
                        reasons[i].append("total")
            if prefer_lang == "Japanese":
                for i in scores:
                    if self.cards[i]["cat"] == 85:
                        scores[i] += 0.2
            elif prefer_lang == "English":
                for i in scores:
                    if self.cards[i]["cat"] == 3:
                        scores[i] += 0.1

            ranked = sorted(scores, key=lambda i: (-scores[i], -self._pub(i)))[:40]
            cands = [self._candidate(i, scores[i]) for i in ranked]
            why = set(reasons[ranked[0]]) if ranked else set()
            exact = "number" in why and bool(why & {"name", "set"})
            sure = exact or bool(ranked) and really_read(self.cards[ranked[0]]["base"], name_sim.get(ranked[0], 0))
            detected_lang = lang
            if not detected_lang and cands:
                detected_lang = cands[0]["language"]
            return {
                "game": "pokemon",
                "parsed": {
                    "names": names[:3],
                    "numbers": ["/".join(x for x in n if x) for n in numbers],
                    "setCodes": sorted(codes),
                    "language": detected_lang,
                },
                "candidates": cands,
                **how_sure(name_sim.get(ranked[0], 0) + 0.8 * ("number" in why) + 0.3 * ("set" in why) if ranked else 0, sure, exact),
            }

    def search(self, query, number=None, language=None, limit=40):
        with self.lock:
            if not self.cards:
                return []
            idx = set()
            scores = defaultdict(float)
            if query:
                for name, sim in self.matcher.match(query, limit=8):
                    if sim < 0.5:
                        continue
                    for i in self.by_base.get(norm(name), []):
                        scores[i] = max(scores[i], sim)
                        idx.add(i)
            if number:
                a, b = num_key(number)
                hits = self.by_num.get((a, b)) if b else self.by_numerator.get(a)
                for i in hits or []:
                    if query and i not in idx:
                        continue
                    scores[i] += 0.8
                    idx.add(i)
                if query:
                    idx = {i for i in idx if scores[i] >= 0.8}
            if language in ("English", "Japanese"):
                cat = 3 if language == "English" else 85
                idx = {i for i in idx if self.cards[i]["cat"] == cat}
            for i in idx:
                if self.groups[self.cards[i]["gid"]]["minor"]:
                    scores[i] -= 0.25
                if "(" in self.cards[i]["name"]:
                    scores[i] -= 0.15
                if self.cards[i]["cat"] == 3:
                    scores[i] += 0.05
            ranked = sorted(idx, key=lambda i: (-scores[i], -self._pub(i)))
            return [self._candidate(i, scores[i]) for i in ranked[:limit]]

    def _candidate(self, i, score):
        c = self.cards[i]
        g = self.groups[c["gid"]]
        return {
            "game": "pokemon",
            "cat": c["cat"],
            "gid": c["gid"],
            "pid": c["pid"],
            "name": c["name"],
            "set": g["name"],
            "setCode": g["abbr"],
            "number": c["number"],
            "rarity": c["rarity"],
            "language": POKEMON_CATEGORIES[c["cat"]],
            "released": g["pub"],
            "score": round(score, 3),
            **self._links(c["pid"]),
            **pokemon_details(c["ptype"], c["stage"], c["name"]),
        }


# --------------------------------------------------------------------------- Digimon and One Piece (TCGplayer catalog)
# Every card of these games has a unique code printed on it ("BT14-011", "OP01-019"), shared by all versions of that
# card: alternate art, reprints, event stamps. The code finds the card; which version it is has to be seen by eye.

CARD_CODE = re.compile(r"^([A-Z]{1,4}\d{0,2})\s*-\s*(\d{2,3})", re.I)
# How the text reader tends to misread each letter and digit of a code: "ST03" comes out as "5T03", "S703" or "$TO3".
MISREAD_LETTERS = {"O": "[O0QDC]", "P": "[PFR]", "S": "[S5$]{1,2}", "T": "[T7Y1I]", "B": "[B8R]", "E": "[EF]",
                   "X": "[XK]", "L": "[L1I]", "M": "[MN]", "D": "[D0O]", "R": "[RA]", "A": "[A4]"}
MISREAD_DIGITS = {"0": "0OQDC", "1": "1IL|!", "2": "2Z", "5": "5S$", "6": "6G", "8": "8B"}
DIGIT = "[" + "".join(MISREAD_DIGITS.values()) + "3479]"
TO_DIGIT = {ord(c): d for d, cs in MISREAD_DIGITS.items() for c in cs}


def card_code(number):
    """'BT14-011 C' -> 'BT14-011' ('' when there is none)."""
    m = CARD_CODE.match((number or "").strip())
    return f"{m.group(1).upper()}-{m.group(2)}" if m else ""


def slashes(value):
    return "/".join(v.strip() for v in (value or "").split(";") if v.strip())


class CodeIndex(CatalogIndex):
    game = ""
    # Sets that hold stamped or re-released versions of cards from a main set.
    minor = re.compile(r"Pre-Release|Release Event|Revision Pack|Demo Deck|Promotion|Collection Sets|Tournament", re.I)

    def __init__(self):
        super().__init__()
        self.by_code = defaultdict(list)
        self.by_base = defaultdict(list)
        self.code_patterns = []  # (letters, patterns for how the code can look when misread)

    def details(self, ext):
        """Deck-building columns: [color identity, card type, subtype, cost]."""
        raise NotImplementedError

    def _entry(self, p, ext):
        number = re.sub(r"\s*-\s*", "-", ext.get("Number") or "")
        if not number and not ext.get("Rarity"):
            return None  # sealed product, not a single card
        return [p["productId"], p["name"], card_code(number) or number, ext.get("Rarity") or "", *self.details(ext)]

    @staticmethod
    def _names(name, number):
        """Returns (name to show, names printed on the card, whether it's a special version)."""
        code = re.escape(number)
        short = re.escape(number.split("-")[-1])
        shown = name
        if number:  # the number has its own column
            shown = re.sub(rf"\s+-\s+{code}(?=\s|$)|\s*\((?:{code}|{short})\)", "", name).strip()
        # Notes about the version, like "(Alternate Art)" or "[Winner]". "(X Antibody)" is part of a Digimon's name,
        # and so are One Piece names in brackets without a space before them, like "Mr.1(Daz.Bonez)".
        printed = re.sub(r"\s+(\((?!X Antibody\))[^)]*\)|\[[^\]]*\])", "", shown).strip()
        return re.sub(r"\s+", " ", shown), [n.strip() for n in printed.split(" // ")], printed != shown

    @staticmethod
    def _home(code, abbr):
        """Is this the set the card came out in? 'BT14-011' belongs to 'BT-14', 'BT2-011' to 'BT01-03A'."""
        m = re.match(r"^([A-Z]+)(\d*)-", code)
        if not m:
            return False
        for part in re.finditer(r"([A-Z]+)-?(\d+)(?:-(\d+))?(?![\d])", abbr.upper()):
            if part.group(1) == m.group(1) and m.group(2):
                first = int(part.group(2))
                if first <= int(m.group(2)) <= int(part.group(3) or first):
                    return True
        return False

    def _activate(self, data):
        cards, groups = [], {}
        by_code, by_base, names = defaultdict(list), defaultdict(list), []
        for key, g in data["groups"].items():
            gid = int(key)
            groups[gid] = {"cat": g["cat"], "name": g["name"], "abbr": g["abbr"], "pub": g["pub"],
                           "minor": bool(self.minor.search(g["name"]))}
            for pid, name, number, rarity, color, ctype, subtype, cost in g.get("cards", []):
                shown, printed, special = self._names(name, number)
                i = len(cards)
                cards.append({
                    "cat": g["cat"], "gid": gid, "pid": pid, "name": shown, "number": number, "rarity": rarity,
                    "words": set(norm(name).split()),
                    # Order of the versions of one card: the original printing first, then the special ones.
                    "rank": 0.15 * self._home(number, g["abbr"]) - 0.25 * groups[gid]["minor"] - 0.2 * special,
                    "details": {"colorIdentity": color, "cardType": ctype, "subtype": subtype, "manaValue": cost},
                })
                if number:
                    by_code[number].append(i)
                for n in printed:
                    by_base[norm(n)].append(i)
                    names.append(n)
        matcher = NameMatcher(names)
        # "BT" + a set number, or just "LM"
        prefixes = {re.match(r"([A-Z]+)(\d*)-", c).groups() for c in by_code if card_code(c)}
        letters = sorted({(w, bool(n)) for w, n in prefixes}, key=lambda x: -len(x[0]))
        with self.lock:
            self.cards, self.groups, self.by_code, self.by_base = cards, groups, by_code, by_base
            self.code_patterns = [(w, self._patterns(w, numbered)) for w, numbered in letters]
            self.matcher = matcher
            self.state = "ready"
            self.message = f"{len(cards):,} {self.label} cards loaded"
        log(f"{self.label} ready: {len(cards)} cards in {len(groups)} sets")

    # ---- reading
    @staticmethod
    def _patterns(letters, numbered):
        if letters == "P":  # promos: "P-094" is short, so only accept it when read cleanly
            return [re.compile(rf"(?<![0-9A-Z])P()\s?[-–—~]\s?({DIGIT}{{3}})")]
        look = "".join(MISREAD_LETTERS.get(c, c) for c in letters)
        looks = [look]
        if "T" in letters:  # a T sometimes comes out as two characters: "ST03" -> "S7103"
            looks.append(look.replace(MISREAD_LETTERS["T"], "(?:7T|71)"))
        number = f"({DIGIT}{{1,2}})" if numbered else "()"
        # The dash can be missing, but then there may be no space either, and a code never starts inside a word:
        # "Wizards of the Coast 1 LO" is not ST1-10.
        dash = r"(?:\s?[-–—~_=.:·•]\s?|)" if numbered else r"\s?[-–—~_=.:·•]\s?"
        return [re.compile(rf"(?<![A-Z])(?={x}\s?{number}{dash}({DIGIT}{{2}}\s?{DIGIT}{{0,3}}))") for x in looks]

    def _to_code(self, letters, a, b):
        a, b = a.translate(TO_DIGIT), re.sub(r"\s", "", b).translate(TO_DIGIT)
        # The rarity mark after the number is often read as more digits ("BT2-0110"), and without a dash it isn't
        # clear where the set number ends: take the split that is a real card.
        options = [f"{letters}{x}-{(a[len(x):] + b)[:n]}" for x in dict.fromkeys((a, a[:1])) for n in (3, 2)]
        return next((c for c in options if c in self.by_code), options[0])

    def read_codes(self, texts):
        """Everything in the text that looks like a card code, with how many of the texts have it."""
        seen = Counter()
        for text in texts:
            t = text.replace("g", "9").upper()
            hits = set()
            for letters, patterns in self.code_patterns:
                for pattern in patterns:
                    found = [self._to_code(letters, m.group(1), m.group(2)) for m in pattern.finditer(t)]
                    hits.update(found)
                    if any(c in self.by_code for c in found):
                        break
            seen.update(hits)
        return seen

    @staticmethod
    def _closeness(number, read, digits):
        """How well this card's code fits the bits of code that were read: one wrong character, or only its end."""
        for c in read:
            if len(c) == len(number) and sum(a != b for a, b in zip(c, number)) == 1 or c == number[:-1]:
                return 0.6
        m = re.match(r"^[A-Z]*(\d*)-(\d{3})$", number)
        if m and re.search(rf"{m.group(1)} ?{m.group(2)}" if len(m.group(1)) == 2 else rf"(?<!\d){m.group(2)}", digits):
            return 0.3
        return 0

    def find_codes(self, texts):
        """Codes of real cards in the text, most often seen first: [(code, times)]."""
        return [(c, n) for c, n in self.read_codes(texts).most_common() if c in self.by_code]

    def read_names(self, lines, limit=6):
        return self.matcher.match_lines(lines, limit=limit, size_weight=0.3) if self.matcher and lines else []

    def is_title(self, name, lines):
        """Is the name a line of its own? Rules and flavor text can hold one too ("near the ice walls; the very")."""
        for line in lines:
            hit = self.read_names([line], 1)
            if hit and hit[0][0] == name and len(norm(name)) >= 0.3 * len(norm(line.get("text", ""))):
                return True
        return False

    def identify(self, name_lines, code_texts, blurry=False):
        if self.state != "ready" and not self.cards:
            return {"error": self.message}
        with self.lock:
            codes = self.find_codes(code_texts)
            names = self.read_names(name_lines)
            scores = defaultdict(float)
            for k, (code, times) in enumerate(codes[:4]):
                for i in self.by_code[code]:
                    scores[i] += 1.2 + 0.1 * min(3, times - 1) - 0.1 * k
            sims = {}
            # A blurry scan turns text into look-alike junk ("Phache"), so only trust near-exact names then.
            for k, (name, sim) in enumerate(names):
                if sim >= (0.8 if blurry else 0.65):
                    for i in self.by_base.get(norm(name), []):
                        # A little less for each next guess, so "Ravemon: Burst Mode" stays ahead of plain "Ravemon".
                        sims[i] = max(sims.get(i, 0), sim - 0.02 * k)
            # A code that is almost right still points to the right card among those with the right name.
            read = self.read_codes(code_texts)
            digits = re.sub(r"[^0-9]", " ", " ".join(code_texts).upper().translate(TO_DIGIT))
            close = {}
            for i, sim in sims.items():
                scores[i] += sim
                number = self.cards[i]["number"]
                if number and number not in close:
                    close[number] = 0 if number in read else self._closeness(number, read, digits)
                scores[i] += close.get(number, 0)
            sure = names and names[0][1] >= 0.85 or any(close.values())
            for i in scores:
                scores[i] += self.cards[i]["rank"]
                if sure and i not in sims:
                    scores[i] -= 0.4  # the name was read well and it isn't this card's: a digit of the code is wrong
            ranked = sorted(scores, key=lambda i: (-scores[i], self._pub(i)))[:40]
            top = ranked[0] if ranked else None
            times = dict(codes).get(self.cards[top]["number"], 0) if ranked else 0
            exact = times and (top in sims or times > 1 and not sims)
            return {
                "game": self.game,
                "parsed": {"names": names[:3], "numbers": [c for c, _ in codes[:2]], "language": None},
                "candidates": [self._candidate(i, scores[i]) for i in ranked],
                **how_sure(scores[top] - self.cards[top]["rank"] if ranked else 0,
                           exact or ranked and really_read(self.cards[top]["name"], sims.get(top, 0)), exact),
            }

    def search(self, query, number=None, set_code=None, limit=40):
        with self.lock:
            if not self.cards:
                return []
            words = set(norm(query).split())
            scores = {}
            if words:
                for name, sim in self.matcher.match(query, limit=8):
                    if sim >= 0.5:
                        for i in self.by_base.get(norm(name), []):
                            scores[i] = max(scores.get(i, 0), sim)
                # Every word typed is somewhere in the listing, e.g. "luffy manga" or "agumon reprint".
                for i, c in enumerate(self.cards):
                    if words <= c["words"]:
                        scores[i] = scores.get(i, 0.5) + 1
            number = re.sub(r"\s", "", number or "").upper()
            if number:
                code = card_code(number)
                m = re.match(r"^([A-Z]+)0*(\d+)-(\d+)$", code)

                def wanted(i):
                    own = self.cards[i]["number"]
                    if own == code or (not code and own.split("-")[-1].lstrip("0") == number.lstrip("0")):
                        return True
                    o = re.match(r"^([A-Z]+)0*(\d+)-(\d+)$", own)  # "OP1-19" for OP01-019
                    return bool(m and o and m.group(1, 2) == o.group(1, 2) and int(m.group(3)) == int(o.group(3)))
                pool = scores if words else {i: 1.0 for i in range(len(self.cards))}
                scores = {i: v for i, v in pool.items() if wanted(i)}
            if set_code:
                key = re.sub(r"[^A-Z0-9]", "", set_code.upper())
                scores = {i: v for i, v in scores.items()
                          if key in re.sub(r"[^A-Z0-9]", "", (self.groups[self.cards[i]["gid"]]["abbr"] or "").upper())
                          or self.cards[i]["number"].startswith(key + "-")}
            ranked = sorted(scores, key=lambda i: (-scores[i] - self.cards[i]["rank"], self._pub(i)))
            return [self._candidate(i, scores[i]) for i in ranked[:limit]]

    def _candidate(self, i, score):
        c = self.cards[i]
        g = self.groups[c["gid"]]
        return {"game": self.game, "cat": c["cat"], "gid": c["gid"], "pid": c["pid"], "name": c["name"],
                "set": g["name"], "setCode": g["abbr"], "number": c["number"], "rarity": c["rarity"],
                "language": self.categories[c["cat"]], "released": g["pub"], "score": round(score, 3),
                **self._links(c["pid"]), **c["details"]}


class DigimonIndex(CodeIndex):
    game = "digimon"
    label = "Digimon"
    path = DIGIMON_INDEX_PATH
    categories = {63: "English"}

    def details(self, ext):
        level = ext.get("LevelLv") or ""
        ctype = ext.get("CardType") or ""
        if ctype in ("", "Option", "Tamer") and only_number(level) and only_number(ext.get("DigimonPowerDP")) and ext.get("DigimonForm"):
            ctype = "Digimon"  # TCGplayer has a few listings with the wrong type
        traits = [f"Lv.{level}" if level.isdigit() else "", ext.get("DigimonForm"), ext.get("DigimonAttribute"),
                  slashes(ext.get("DigimonType"))]
        return [slashes(ext.get("Color")), ctype,
                " · ".join(t for t in traits if t and t not in ("-", "Unknown")), only_number(ext.get("PlayCost"))]


class OnePieceIndex(CodeIndex):
    game = "onepiece"
    label = "One Piece"
    path = ONEPIECE_INDEX_PATH
    categories = {68: "English"}

    def details(self, ext):
        traits = [slashes(ext.get("Subtypes")), slashes(ext.get("Attribute"))]
        return [slashes(ext.get("Color")), ext.get("CardType") or "", " · ".join(t for t in traits if t and t != "?"),
                only_number(ext.get("Cost"))]


def only_number(value):
    return value if re.match(r"^\d+$", value or "") else ""


# --------------------------------------------------------------------------- Magic: The Gathering (Scryfall -> TCGplayer)

MTG_LANGS = {
    "EN": "English", "JA": "Japanese", "JP": "Japanese", "DE": "German", "FR": "French", "IT": "Italian",
    "ES": "Spanish", "SP": "Spanish", "PT": "Portuguese", "RU": "Russian", "KO": "Korean", "KR": "Korean",
    "ZHS": "Chinese (Simplified)", "CS": "Chinese (Simplified)", "ZHT": "Chinese (Traditional)",
    "CT": "Chinese (Traditional)", "PH": "Phyrexian",
}


def shown_names(card):
    """The names printed on this card (or its sides) when they aren't its real name."""
    found = []
    for side in [card] + (card.get("card_faces") or []):
        for key in ("flavor_name", "printed_name"):
            name = side.get(key)
            if name and name not in (card.get("name"), side.get("name")) and name not in found:
                found.append(name)
    return found


class MtgIndex:
    def __init__(self):
        self.state = "loading"
        self.message = "Loading Magic card names…"
        self.matcher = None
        self.face_to_full = {}
        self.alt_names = {}  # "Master Emerald Shrine" -> "Command Tower"
        self.sets = {}
        self.lock = threading.Lock()
        self.answers = {}  # what Scryfall answered today: a second look at a card, or its next copy, asks the same again

    def _ask(self, url):
        """A page from Scryfall, or None when there is no such card."""
        at, value = self.answers.get(url, (0, None))
        if time.time() - at < DAY:
            return value
        try:
            value = http_get_json(url)
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
            value = None
        if len(self.answers) > 400:
            self.answers.clear()
        self.answers[url] = (time.time(), value)
        return value

    def start(self):
        threading.Thread(target=self._load, daemon=True).start()

    def _cached(self, path, url, transform):
        data = load_json(path)
        if data and time.time() - data.get("fetched", 0) < DAY:
            return data["value"]
        try:
            value = transform(http_get_json(url))
            save_json(path, {"fetched": time.time(), "value": value})
            return value
        except Exception:
            if data:
                return data["value"]
            raise

    def _alternate_names(self):
        """Some printings show another name than the card's own, like Secret Lair and other crossover cards. The card
        lists work without these, so a failed download is no reason to stop."""
        data = load_json(MTG_ALT_NAMES_PATH)
        if data and time.time() - data.get("fetched", 0) < DAY:
            return data["value"]
        try:
            q = urllib.parse.quote("game:paper lang:en (has:flavorname or has:printedname)")
            url, value = f"{SCRYFALL}/cards/search?q={q}&unique=prints", {}
            while url:
                page = http_get_json(url)
                for card in page["data"]:
                    for name in shown_names(card):
                        value[name] = card["name"]
                url = page.get("next_page")
            save_json(MTG_ALT_NAMES_PATH, {"fetched": time.time(), "value": value})
            return value
        except Exception as e:  # noqa: BLE001
            log("Alternate Magic names not updated:", repr(e))
            return data["value"] if data else {}

    def _load(self):
        try:
            names = self._cached(MTG_NAMES_PATH, f"{SCRYFALL}/catalog/card-names", lambda d: d["data"])
            sets = self._cached(
                MTG_SETS_PATH, f"{SCRYFALL}/sets",
                lambda d: {s["code"]: {"name": s["name"], "tcg": s.get("tcgplayer_id"), "released": s.get("released_at") or "",
                                       "type": s.get("set_type") or ""}
                           for s in d["data"]},
            )
            face_to_full = {}
            all_names = list(names)
            full_names = {norm(n) for n in names}
            for n in names:
                if " // " in n:
                    for face in n.split(" // "):
                        # only map a face to its double-faced card when no standalone card has that name
                        if norm(face) not in full_names:
                            face_to_full.setdefault(face, n)
                            all_names.append(face)
            alt_names = {a: n for a, n in self._alternate_names().items() if norm(a) not in full_names}
            for a, n in alt_names.items():
                face_to_full[a] = n
                all_names.append(a)
            matcher = NameMatcher(all_names)
            with self.lock:
                self.matcher, self.face_to_full, self.alt_names, self.sets = matcher, face_to_full, alt_names, sets
                self.state = "ready"
                self.message = f"{len(names):,} Magic card names loaded"
            log(f"MTG ready: {len(names)} names, {len(sets)} sets")
        except Exception as e:  # noqa: BLE001
            log("MTG load error:", repr(e))
            self.state = "error"
            self.message = f"Could not download Magic card names from Scryfall: {e}"

    def parse_bottom(self, texts, strong_only=False):
        set_code, number, lang = None, None, None
        for text in texts:
            up = text.upper().replace("\n", " ")
            for m in re.finditer(r"\b([A-Z0-9]{3,5})\s*[•·*.,:\-+»«]?\s*(EN|JA|JP|DE|FR|IT|ES|SP|PT|RU|KO|KR|ZHS|ZHT|CS|CT|PH)\b", up):
                if m.group(1).lower() in self.sets:
                    set_code = set_code or m.group(1).lower()
                    lang = lang or MTG_LANGS.get(m.group(2))
            if strong_only:
                continue
            if not set_code:
                for tok in re.findall(r"\b([A-Z][A-Z0-9]{2,4})\b", up):
                    if tok.lower() in self.sets and tok not in ("THE", "AND", "ILL", "TM"):
                        set_code = tok.lower()
                        break
            if not number:
                m = re.search(r"\b([CURMLST])\s+(\d{3,4})\b", up) or None
                if m:
                    number = str(int(m.group(2)))
                else:
                    m = re.search(r"\b(\d{1,4})([A-Z★]?)\s*(?:/\s*\d{1,4})?\s+([CURMLST])\b", up)
                    if m:
                        number = str(int(m.group(1))) + (m.group(2).lower() if m.group(2) not in ("", "★") else "")
                    else:
                        m = re.search(r"\b0(\d{2,3})\b", up)
                        if m:
                            number = str(int(m.group(1)))
        return set_code, number, lang

    def _card_to_candidate(self, card, score=0.0):
        images = card.get("image_uris") or ((card.get("card_faces") or [{}])[0].get("image_uris") or {})
        s = self.sets.get(card.get("set"), {})
        pid = card.get("tcgplayer_id")
        if (s.get("type") and s["type"] not in MTG_MAIN_SET_TYPES) or card.get("set") == "plst":
            score -= 0.1
        return {
            "game": "mtg",
            "cat": MTG_CATEGORY,
            "gid": s.get("tcg"),
            "pid": pid,
            "etchedPid": card.get("tcgplayer_etched_id"),
            "name": card.get("name"),
            "shownName": " // ".join(shown_names(card)),
            "set": card.get("set_name"),
            "setCode": (card.get("set") or "").upper(),
            "number": card.get("collector_number"),
            "rarity": (card.get("rarity") or "").title(),
            "finishes": card.get("finishes") or [],
            "language": "English",
            "released": card.get("released_at") or "",
            "image": images.get("normal") or images.get("small") or "",
            "thumb": images.get("small") or images.get("normal") or "",
            "url": f"https://www.tcgplayer.com/product/{pid}" if pid else (card.get("purchase_uris") or {}).get("tcgplayer", ""),
            "scryfallPrices": card.get("prices") or {},
            "score": round(score, 3),
            **mtg_details(card),
        }

    def prints_of(self, name, limit=60, set_code=None):
        q = urllib.parse.quote(f'!"{name}"' + (f" set:{set_code}" if set_code else ""))
        url = f"{SCRYFALL}/cards/search?q={q}&unique=prints&order=released&dir=desc&include_variations=true"
        # Playtest cards and other oddities only show up when asked for.
        cards = (self._ask(url) or self._ask(url + "&include_extras=true") or {}).get("data", [])
        # '!"Lightning Bolt"' also returns double-faced cards with a 'Lightning Bolt' face; keep the real card first.
        exact = [c for c in cards if norm(c.get("name")) == norm(name)]
        return (exact or cards)[:limit]

    def read_print(self, texts):
        """Everything the small print could say, with how often it was read that way: set codes, collector numbers, and
        numbers that need a letter read as a digit ("OS00") and so only count when the card exists. Also all
        words that could be a set code, and those in front of the language ("BLO · EN")."""
        sets, numbers, guesses, tokens, near = Counter(), Counter(), Counter(), set(), set()
        for text in texts:
            up = text.upper().replace("\n", "  ")
            code, _number, _lang = self.parse_bottom([text], strong_only=True)
            if code:
                sets[code] += 1
            tokens.update(re.findall(r"(?<![A-Z0-9])[A-Z0-9]{3,4}(?![A-Z0-9])", up))
            near.update(re.findall(r"(?<![A-Z0-9])([A-Z0-9]{3})\s*[•·*.,:\-+»«]{0,2}\s*EN\b", up))
            found = {m.group(1) for m in re.finditer(r"(?<![A-Z0-9])[CURMLSTP] ?(\d{4})(?!\d)", up)}
            found |= {m.group(1) for m in re.finditer(r"(?<![A-Z0-9])(\d{3})\s?/\s?\d{2,3}(?!\d)", up)}
            found |= {m.group(1) for m in re.finditer(r"(?<![A-Z0-9])(\d{1,3})/\d{2,3}(?!\d)", up)}
            found |= {m.group(1) for m in re.finditer(r"(?<![A-Z0-9])(0\d{2,3})(?!\d)", up)}
            numbers.update({str(int(n)) for n in found if int(n)})
            look = {w.translate(TO_DIGIT) for w in re.findall(rf"(?<![A-Z0-9])(?:[CURMLSTP] ?)?({DIGIT}{{3,5}})(?![A-Z0-9])", up)}
            guesses.update({str(int(n)) for n in look if n.isdigit() and int(n)} - {str(int(n)) for n in found})
        return sets, numbers, guesses, tokens, near

    LANDS = ("Plains", "Island", "Swamp", "Mountain", "Forest")

    def land_name(self, type_lines):
        """'Basic Land — Swamp' also says what the card is called."""
        for line in type_lines:
            words = [w for w in norm(line.get("text")).split() if len(w) > 3]

            def like(w, x):
                return difflib.SequenceMatcher(None, w, x).ratio()
            # Junk has one of these words now and then, but not "Basic Land" (or its parts) next to a kind of land.
            if not any(w == "land" or like(w, "basic") >= 0.8 for w in words):
                continue
            # ("Land" itself is much like "Island", so it doesn't count as one.)
            fit, land = max(((like(w, x.lower()), x) for w in words if w != "land" for x in self.LANDS), default=(0, ""))
            if fit >= 0.8:
                return ("Snow-Covered " if "snow" in words else "") + land
        return None

    TYPE_LINE = re.compile(r"\W*((basic|legendary|snow|artifact|enchantment)\s+)*"
                           r"(land|creature|artifact|enchantment|instant|sorcery|planeswalker)\b", re.I)

    def middle_name(self, lines):
        """Some full-art cards have their name in the middle, right above a line like 'Land — Mountain Forest'."""
        found = []
        for above, line in zip(lines, lines[1:]):
            if self.TYPE_LINE.match(line.get("text") or "") and len(norm(above.get("text"))) > 3:
                found += self.matcher.match_lines([above], limit=2)
        return max(found, key=lambda x: x[1], default=None)

    def suspects(self, names, sets, numbers, guesses, tokens, near):
        """Every card this could be, one of each artwork, going by names that fit a little and small print that was
        partly read. The page compares their pictures with the scan."""
        fit = {}
        for n, s in names:
            full = self.face_to_full.get(n, n)
            if s >= 0.6 and full not in self.LANDS:
                fit[full] = max(s, fit.get(full, 0))
        parts = [f'!"{n}"' for n in fit][:8]
        codes = [c for c in sets] + [t.lower() for t in tokens if t.lower() in self.sets and not t.isdigit()]
        codes += [c for c in self.sets if len(c) == 3 and any(sum(a == b for a, b in zip(c.upper(), t)) == 2 for t in near)]
        cns = [n for n, _ in (numbers + guesses).most_common(4)]
        if codes and cns:
            parts.append(f"(({' or '.join('cn:' + n for n in cns)}) ({' or '.join('e:' + c for c in dict.fromkeys(codes[:40]))}))")
        if not parts:
            return []
        q = urllib.parse.quote(f"game:paper ({' or '.join(parts)})")
        cards = (self._ask(f"{SCRYFALL}/cards/search?q={q}&unique=prints&order=released&dir=desc") or {}).get("data", [])
        seen, count, out = set(), Counter(), []
        for card in cards:
            art = card.get("illustration_id") or (card.get("card_faces") or [{}])[0].get("illustration_id")
            key = (card["name"], art, card.get("border_color") == "borderless" or card.get("full_art"), "showcase" in (card.get("frame_effects") or []))
            if key not in seen and count[card["name"]] < 14:
                seen.add(key)
                count[card["name"]] += 1
                out.append(self._card_to_candidate(card, fit.get(card["name"], 0.7)))
        out.sort(key=lambda c: -c["score"])
        return out[:60]

    def identify(self, top_lines, bottom_texts, blurry=False, type_lines=(), quick=False, mid_lines=(), name=None, spot=False):
        """quick: only look the card up if the reading makes sense, for a picture that may be upside down.
        name: which card it is, when the pictures have shown that. spot: list what it could be, for the pictures to show."""
        if self.state != "ready":
            return {"error": self.message}
        set_code, number, lang = self.parse_bottom(bottom_texts)
        sets, numbers, guesses, tokens, near = self.read_print(bottom_texts)
        if sets:
            set_code = sets.most_common(1)[0][0]
        if numbers:
            number = numbers.most_common(1)[0][0]
        names = longer_name(self.matcher.match_lines(top_lines, limit=8 if spot else 5)) if top_lines else []
        middle = self.middle_name(mid_lines) or self.middle_name(type_lines)
        if middle and really_read(*middle) and not (names and really_read(*names[0])):
            names = [middle] + [n for n in names if n[0] != middle[0]]
        if spot:
            return {"game": "mtg", "candidates": self.suspects(names + ([middle] if middle else []), sets, numbers, guesses, tokens, near)}
        if name:
            names = [(name, 1.0)]
        land = self.land_name(type_lines)
        if land and not name and not (names and really_read(*names[0])):
            names = [(land, 0.95)] + [n for n in names if n[0] != land]
        # A blurry scan turns text into look-alike junk ("Phache"), so only trust near-exact names then.
        min_sim = 0.8 if blurry else 0.62
        cands, seen = [], set()

        def add(card, score):
            key = card.get("id")
            if key in seen:
                return
            seen.add(key)
            cands.append(self._card_to_candidate(card, score))

        def fits(card):
            """How well the small print fits this printing: (set, number), each 0 to 1."""
            code, own = card.get("set") or "", card.get("collector_number") or ""
            plain = re.sub(r"\D+$", "", own)
            total = sum(numbers.values()) + 0.5 * sum(guesses.values())
            by_number = (numbers[plain] + 0.5 * guesses[plain]) / total if total else 0
            by_number = (0.4 + 0.6 * by_number if by_number else 0) - 0.1 * (by_number > 0 and own != plain)  # "1477★"
            by_set = 1.0 if sets and code == set_code else 0.0
            if not by_set and by_number and code.upper() in tokens:
                by_set = 0.8  # the right code next to the right number is no accident
            elif not by_set and not sets and len(code) == 3:  # "BLO" for BLB
                by_set = 0.3 * any(sum(a == b for a, b in zip(code.upper(), t)) == 2 for t in near)
            return by_set, by_number

        best_name, best_sim = (names[0] if names else (None, 0))
        known = bool(best_name) and really_read(best_name, best_sim)
        shown = norm(best_name) if best_name in self.alt_names else None  # only some printings have this name
        best_name = self.face_to_full.get(best_name, best_name)
        sure = exact = unproven = proven = False
        if known:
            # A basic land has hundreds of printings: only get those of its set.
            basic = best_name.replace("Snow-Covered ", "") in self.LANDS and sets
            cards = self.prints_of(best_name, set_code=set_code) if basic else []
            cards = cards or self.prints_of(best_name, limit=175)
            has_name = [c for c in cards if shown and shown in map(norm, shown_names(c))]
            right = []
            for card in cards:
                by_set, by_number = fits(card)
                if by_set >= 0.8 and by_number >= 0.5:
                    right.append(by_number)
                add(card, best_sim + (1.6 if by_set >= 0.8 and by_number >= 0.5 else 0) + 0.5 * by_set + 0.4 * by_number
                    + (1.0 if card in has_name else 0))
            right.sort(reverse=True)  # two numbers read equally often don't settle it
            exact = (len(cands) == 1 and not basic or len(has_name) == 1
                     or len(right) == 1 or len(right) > 1 and right[0] > right[1] + 0.05)
            proven = bool(right) and exact
            for n, _ in numbers.most_common(2) if sets and not exact else []:
                # The small print says it's another card. One of the two was misread: the pictures will tell.
                card = self._ask(f"{SCRYFALL}/cards/{set_code}/{urllib.parse.quote(n)}")
                if card and card["id"] not in seen:
                    add(card, max(c["score"] for c in cands) - 0.01 if cands else best_sim)
                    unproven = True
                    break
        else:  # the name wasn't clear: go by the set and number
            for n in [n for n, _ in numbers.most_common(3)] or [number]:
                card = self._ask(f"{SCRYFALL}/cards/{set_code}/{urllib.parse.quote(n)}") if set_code and n else None
                if not card:
                    continue
                sim = max([difflib.SequenceMatcher(None, norm(card["name"]), norm(x)).ratio() for x, _ in names] + [0])
                if sim >= 0.6 or not names or best_sim < 0.6:
                    add(card, 2.0 + sim)
                    exact = sim >= 0.8
                    sure = exact or bool(sets[set_code] and numbers[n])
                    unproven = not exact
                    break
        found = {"game": "mtg", "parsed": {"names": names[:3], "setCode": (set_code or "").upper(), "number": number, "language": lang}}
        if quick and not known and not sure:
            return {**found, "candidates": [], "quick": True, **how_sure(max(best_sim, cands[0]["score"] if cands else 0), False, False)}
        if best_name and min_sim <= best_sim and not known:
            for card in self.prints_of(best_name):
                by_set, by_number = fits(card)
                add(card, best_sim + 0.5 * by_set + 0.4 * by_number + (1.0 if shown and shown in map(norm, shown_names(card)) else 0))
        # second-best name, in case OCR confused two similar names
        if len(names) > 1 and names[1][1] >= max(0.7, min_sim) and names[1][1] > best_sim - 0.08 and not exact:
            for card in self.prints_of(self.face_to_full.get(names[1][0], names[1][0]), limit=20):
                add(card, names[1][1] - 0.05)
        cands.sort(key=lambda c: (-c["score"], -date_num(c["released"])))
        if not sets and cands and cands[0]["setCode"] != found["parsed"]["setCode"]:
            found["parsed"]["setCode"] = ""  # some other three letters
        return {
            **found, "candidates": cands[:40 if exact else 120], "unproven": unproven,  # the name and the small print don't agree
            "proven": proven,  # they do, so there is no need to compare pictures
            **how_sure(cands[0]["score"] if cands else 0, sure or known and cands, exact),
        }

    def search(self, query, number=None, set_code=None):
        if self.state != "ready":
            return []
        cands = []
        if set_code and number:
            card = self._ask(f"{SCRYFALL}/cards/{set_code.lower()}/{urllib.parse.quote(number.lstrip('0') or '0')}")
            if card:
                cands.append(self._card_to_candidate(card, 3))
        if query:
            names = self.matcher.match(query, limit=3)
            words = set(norm(query).split())
            if words and (not names or names[0][1] < 0.85):  # "zangief" for "Zangief, the Red Cyclone"
                part = sorted((n for n, k in zip(self.matcher.display, self.matcher.normed) if words <= set(k.split())), key=len)
                names = [(part[0], 0.9)] + names if part else names
            if names and names[0][1] >= 0.5:
                name = self.face_to_full.get(names[0][0], names[0][0])
                for card in self.prints_of(name, limit=175):
                    score = names[0][1] + (0.5 if names[0][0] in shown_names(card) else 0)
                    if number and card.get("collector_number") == number.lstrip("0"):
                        score += 0.5
                    if set_code and card.get("set") == set_code.lower():
                        score += 0.5
                    cands.append(self._card_to_candidate(card, score))
        cands.sort(key=lambda c: -c["score"])
        return cands[:40]


# --------------------------------------------------------------------------- game detection

def guess_game(read):
    """Weigh the clues printed on each kind of card, then fall back to which name list matches better."""
    top, bottom = read["top"], read["bottom"]
    text = " ".join([ln.get("text", "") for ln in top + read["band"] + read["low"]] + bottom + read["codes"])
    up = text.upper()

    def clues(*patterns):
        return sum(bool(re.search(p, up)) for p in patterns)

    poke = 2 * clues(r"\bH\s?P\b") + clues(
        r"NINTENDO", r"POK[EÉ]MON", r"CREATURES", r"GAME\s*FREAK", r"\bI?LLUS", r"WEAKNESS", r"RETREAT",
        r"RESISTANCE", r"STAGE\s*[12]", r"EVOLVES", r"\bTRAINER\b", r"SUPPORTER")
    mt = 2 * clues(r"WIZARDS|COAST") + clues(r"\b[CURM]\s+0\d{3}\b|\b0\d{3}\s+[CURM]\b")
    if POKEMON.cards:
        numbers, codes, _ = POKEMON.parse_bottom(bottom)
        poke += 2 * bool(numbers) + 2 * bool(codes)
    if MTG.state == "ready":
        set_code, _, _ = MTG.parse_bottom(bottom, strong_only=True)
        mt += 3 * bool(set_code)
    p = POKEMON.matcher.match_lines(top, 1) if POKEMON.matcher else []
    m = MTG.matcher.match_lines(top, 1) if MTG.matcher else []
    ps = p[0][1] if p else 0
    ms = m[0][1] if m else 0
    poke += 2 * max(0.0, ps - ms) * 3
    mt += 2 * max(0.0, ms - ps) * 3

    scores = {"pokemon": poke, "mtg": mt}
    for index, lines, cues in (
            (DIGIMON, read["band"], clues(r"\bDIGIMON\b", r"DIGIVOL", r"DIGI.?EGG", r"INHERITED", r"\bL[VY]\.?\s?[2-7]\b",
                                          r"\b(ROOKIE|CHAMPION|ULTIMATE|MEGA|IN.TRAINING)\b", r"\bVACCINE\b|\bVIRUS\b",
                                          r"\bSECURITY\b", r"\bTAMER")),
            (ONEPIECE, read["low"], clues(r"\bCHARACTER\b", r"\bLEADER\b", r"\bDON\s?!", r"\bCOUNTER\b", r"\bPIRATES\b",
                                          r"STRAW HAT", r"\bEVENT\b"))):
        if not index.cards:
            continue
        score = min(4, cues)
        found = index.find_codes(read["codes"])
        clean = [c for c in found if re.search(rf"(?<![A-Z0-9]){c[0]}(?!\d)", up)]
        if clean:  # a cleanly read code is nearly impossible to get off another game's card by accident
            score += 2 if clean[0][0].startswith("P-") else 6
        elif found and not found[0][0].startswith("P-"):  # one that needed some guessing is a weaker clue
            score += 5 if found[0][1] > 1 else 3
        names = index.read_names(lines, 1)
        if names and names[0][1] >= 0.8 and index.is_title(names[0][0], lines):
            score += 1 + 15 * (names[0][1] - 0.8)
        if not clean:  # the copyright line of another game
            score -= 4 * clues(r"WIZARDS\s+OF", r"NINTENDO|GAME\s*FREAK")
        scores[index.game] = score
    best = max(scores.values())
    if poke == mt == best:
        return "pokemon" if ps >= ms else "mtg"
    return max(scores, key=scores.get)


# --------------------------------------------------------------------------- prices (TCGplayer via tcgcsv)

_price_cache = {}
_price_lock = threading.Lock()


def group_prices(cat, gid):
    key = (int(cat), int(gid))
    with _price_lock:
        hit = _price_cache.get(key)
        if hit and time.time() - hit[0] < PRICE_TTL:
            return hit[1]
    res = http_get_json(f"{TCGCSV}/{cat}/{gid}/prices")["results"]
    by_pid = defaultdict(list)
    for r in res:
        by_pid[r["productId"]].append({
            "printing": r.get("subTypeName") or "Normal",
            "market": r.get("marketPrice"),
            "low": r.get("lowPrice"),
            "mid": r.get("midPrice"),
            "high": r.get("highPrice"),
        })
    with _price_lock:
        _price_cache[key] = (time.time(), by_pid)
    return by_pid


def prices_for(cat, gid, pid, etched_pid=None):
    if not gid or not pid:
        return []
    by_pid = group_prices(cat, gid)
    rows = list(by_pid.get(int(pid), []))
    if etched_pid:
        for r in by_pid.get(int(etched_pid), []):
            r = dict(r)
            r["printing"] = "Foil Etched"
            rows.append(r)
    order = {"Normal": 0, "Holofoil": 1, "Reverse Holofoil": 2, "Foil": 3, "Foil Etched": 4}
    rows.sort(key=lambda r: order.get(r["printing"], 9))
    return rows


def lookup_price(rows, printing):
    """The price of one printing: Market Price, or the middle or lowest listing if it has none."""
    for r in rows:
        if r["printing"].lower() == printing.lower():
            return next((float(r[k]) for k in ("market", "mid", "low") if r.get(k) is not None), None)
    return None


class PriceLookup:
    """Today's prices for cards that were recorded earlier, going by TCGplayer's product number and the printing."""

    def __init__(self):
        for ix in (POKEMON, DIGIMON, ONEPIECE, MTG):
            if ix.state != "ready":
                raise RuntimeError("The card lists are still loading. Try again in a minute.")
        self.where = {c["pid"]: (c["cat"], c["gid"]) for ix in (POKEMON, DIGIMON, ONEPIECE) for c in ix.cards}
        self.failed = []  # sets whose prices couldn't be downloaded

    def place(self, card):
        """(category, set number) TCGplayer keeps this card's price under, or None."""
        pid = int(card["productId"])
        if pid in self.where:
            return self.where[pid]
        tcg = (MTG.sets.get(card["setCode"].lower()) or {}).get("tcg")
        return (MTG_CATEGORY, tcg) if tcg else None

    def group(self, place):
        try:
            return place, group_prices(*place)
        except Exception as e:  # noqa: BLE001
            log("Prices could not be downloaded:", place, repr(e))
            self.failed.append(place)
            return place, None

    def ask_scryfall(self, card):
        """For Magic cards TCGplayer files under another set, and etched foils, which have a product of their own."""
        try:
            c = http_get_json(f"{SCRYFALL}/cards/tcgplayer/{card['productId']}")
        except Exception as e:  # noqa: BLE001
            if getattr(e, "code", None) != 404:
                self.failed.append(card["productId"])
            return None
        p, etched = c.get("prices") or {}, c.get("tcgplayer_etched_id")
        tcg = (MTG.sets.get(c.get("set")) or {}).get("tcg")
        if tcg:
            price = lookup_price(prices_for(MTG_CATEGORY, tcg, card["productId"], etched), card["printing"])
            if price is not None:
                return price
        value = p.get({"normal": "usd", "foil": "usd_foil", "foil etched": "usd_etched"}.get(card["printing"].lower(), ""))
        return float(value) if value else None

    def add_prices(self, cards):
        """Gives every card a "base": today's price of a Near Mint copy, or None."""
        known = [c for c in cards if c["productId"]]
        places = {id(c): self.place(c) for c in known}
        with ThreadPoolExecutor(6) as pool:
            groups = dict(pool.map(self.group, {p for p in places.values() if p}))
        asked = {}
        for c in cards:
            c["base"] = None
            place = places.get(id(c))
            if place and groups[place] is None:
                continue  # no connection: don't guess
            if place:
                c["base"] = lookup_price(groups[place].get(int(c["productId"]), []), c["printing"])
            if c["base"] is None and c["productId"] and int(c["productId"]) not in self.where:
                key = (c["productId"], c["printing"])
                if key not in asked:
                    asked[key] = self.ask_scryfall(c)
                c["base"] = asked[key]
            # These have the price of the English card. (Japanese Pokemon cards have a list and prices of their own.)
            c["foreign"] = c["language"] not in ("", "English") and not (place and POKEMON_CATEGORIES.get(place[0]) == c["language"])


# --------------------------------------------------------------------------- config, csv, google sheet

CSV_HEADERS = ["Date Added", "Box", "Box ID", "Game", "Card Name", "Set", "Set Code", "Card #", "Rarity", "Printing",
               "Condition", "Language", "Color Identity", "Card Type", "Subtype", "Mana Value",
               "Quantity", "Price (USD)", "Total (USD)", "Price When Added", "Price Updated",
               "TCGplayer Link", "TCGplayer Product ID"]
# Files written by older versions named the price column differently.
CSV_ALIASES = {"Price (USD)": ["Market Price (USD)"]}
SHEET_CONNECTOR_VERSION = 4   # matches VERSION in google-apps-script/Code.gs
SHEET_ROWS_VERSION = 3        # from this version on, added cards arrive complete (older ones miss boxes, quantity…)
SHEET_STATE = {"version": None}  # connector version the sheet last reported (None = not heard from yet)
BOXES_PATH = os.path.join(DATA, "boxes.json")


# --------------------------------------------------------------------------- storage boxes
# Every card added while a box is selected gets the box's next number: box "A" -> A0001, A0002, …
# A row with quantity 16 takes 16 numbers (A0141–A0156), so the numbers count physical cards.

class BoxError(ValueError):
    pass


class Boxes:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()

    def _load(self):
        if not os.path.exists(self.path):
            return {"current": "", "boxes": []}
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError) as e:
            # Never silently start over: that would hand out numbers that are already in use.
            raise BoxError(f"data/boxes.json can't be read ({e}). Fix or restore it before adding cards to a box.")
        data.setdefault("current", "")
        data.setdefault("boxes", [])
        return data

    def _save(self, data):
        save_json(self.path, data)

    @staticmethod
    def _find(data, name):
        key = (name or "").strip().casefold()
        return next((b for b in data["boxes"] if b["name"].casefold() == key), None)

    @staticmethod
    def _clean_name(name):
        name = re.sub(r"[\x00-\x1f\x7f]", "", str(name or "")).strip()
        if not name:
            raise BoxError("Give the box a name.")
        if len(name) > 24:
            raise BoxError("Box names can be at most 24 characters.")
        return name

    @staticmethod
    def _clean_next(value):
        try:
            n = int(str(value).strip())
        except ValueError:
            raise BoxError("The next number must be a whole number.")
        if not 1 <= n <= 999999:
            raise BoxError("The next number must be between 1 and 999999.")
        return n

    @staticmethod
    def label(name, n):
        # "A" + 1 -> "A0001". A name ending in a digit gets a dash ("Box2-0001") so the number stays readable.
        return f"{name}{'-' if name[-1:].isdigit() else ''}{n:04d}"

    @classmethod
    def label_range(cls, name, start, count):
        first = cls.label(name, start)
        return first if count == 1 else f"{first}–{cls.label(name, start + count - 1)}"

    @staticmethod
    def name_of(box_id):
        """The box a Box ID belongs to: "A0141–A0156" -> "A", "Box2-0001" -> "Box2"."""
        first = box_id.split("–")[0].strip()
        m = re.match(r"^(.*\d)-\d{4,6}$", first) or re.match(r"^(.*\D)\d{4,6}$", first)
        return m.group(1) if m else first

    def state(self):
        with self.lock:
            return self._public(self._load())

    def _public(self, data):
        return {"current": data["current"], "boxes": [
            {"name": b["name"], "next": b["next"], "nextId": self.label(b["name"], b["next"])} for b in data["boxes"]]}

    def change(self, body):
        action = body.get("action")
        with self.lock:
            data = self._load()
            if action == "add":
                name = self._clean_name(body.get("name"))
                if self._find(data, name):
                    raise BoxError(f'There is already a box called "{name}".')
                data["boxes"].append({"name": name, "next": self._clean_next(body.get("next") or 1)})
                if body.get("select", True):
                    data["current"] = name
            elif action == "update":
                box = self._find(data, body.get("name"))
                if not box:
                    raise BoxError(f'No box called "{body.get("name")}".')
                if "newName" in body:
                    new = self._clean_name(body.get("newName"))
                    other = self._find(data, new)
                    if other and other is not box:
                        raise BoxError(f'There is already a box called "{new}".')
                    if data["current"].casefold() == box["name"].casefold():
                        data["current"] = new
                    box["name"] = new
                if "next" in body:
                    box["next"] = self._clean_next(body.get("next"))
            elif action == "delete":
                box = self._find(data, body.get("name"))
                if not box:
                    raise BoxError(f'No box called "{body.get("name")}".')
                data["boxes"].remove(box)
                if data["current"].casefold() == box["name"].casefold():
                    data["current"] = ""
            elif action == "select":
                name = (body.get("name") or "").strip()
                if name and not self._find(data, name):
                    raise BoxError(f'No box called "{name}".')
                data["current"] = self._find(data, name)["name"] if name else ""
            elif action == "move":
                box = self._find(data, body.get("name"))
                if not box:
                    raise BoxError(f'No box called "{body.get("name")}".')
                i = data["boxes"].index(box)
                j = max(0, min(len(data["boxes"]) - 1, i + (1 if body.get("direction") == "down" else -1)))
                data["boxes"][i], data["boxes"][j] = data["boxes"][j], data["boxes"][i]
            else:
                raise BoxError("Unknown box action.")
            self._save(data)
            return self._public(data)

    def assign(self, name, count, write):
        """Reserve `count` numbers in box `name`, call write(box_name, box_id) and only then keep them.
        If write fails (e.g. collection.csv is open in Excel), the numbers are not used up."""
        with self.lock:
            data = self._load()
            box = self._find(data, name)
            if not box:
                raise BoxError(f'The box "{name}" no longer exists. Pick another box.')
            start = box["next"]
            box_id = self.label_range(box["name"], start, count)
            # Save the new "next" first: if anything fails after this, numbers may be skipped but never reused.
            box["next"] = start + count
            self._save(data)
            try:
                write(box["name"], box_id)
            except Exception:
                box["next"] = start
                self._save(data)
                raise
            return box_id, self._public(data)


BOXES = Boxes(BOXES_PATH)


# --------------------------------------------------------------------------- rapid scan pictures
# Rapid scan saves a picture of every card, to be identified and recorded later in Review. Each picture is its own
# set of files in data/scans (picture, thumbnail, and a small .json with the box, condition and foil setting that
# were chosen when it was taken), so one damaged file can never affect the others. The files are deleted once the
# card is recorded.

SCANS_DIR = os.path.join(DATA, "scans")
CONDITIONS = ("Near Mint", "Lightly Played", "Moderately Played", "Heavily Played", "Damaged")
SCAN_ID = re.compile(r"^\d{6,}-\d{8}-\d{6}$")


class ScanError(ValueError):
    pass


class Scans:
    def __init__(self, folder):
        self.folder = folder
        self.lock = threading.RLock()
        self.items = None    # id -> details, in the order the pictures were taken
        self.claimed = set()  # pictures being recorded right now
        self.seq = 0

    def _path(self, sid, ext):
        return os.path.join(self.folder, sid + ext)

    def _write(self, sid, ext, data):
        path = self._path(sid, ext)
        tmp = path + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        retry_locked(lambda: os.replace(tmp, path))

    def _write_details(self, sid, details):
        self._write(sid, ".json", json.dumps(details, ensure_ascii=False).encode("utf-8"))

    @staticmethod
    def _clean(fields):
        out = {}
        if "box" in fields:
            out["box"] = re.sub(r"[\x00-\x1f\x7f]", "", str(fields["box"] or "")).strip()[:24]
        if "condition" in fields:
            out["condition"] = fields["condition"] if fields["condition"] in CONDITIONS else "Near Mint"
        if "finish" in fields:
            out["finish"] = "foil" if fields["finish"] == "foil" else "normal"
        return out

    def _load(self):
        if self.items is not None:
            return
        items = {}
        names = sorted(os.listdir(self.folder)) if os.path.isdir(self.folder) else []
        for name in names:
            sid, ext = os.path.splitext(name)
            if not SCAN_ID.match(sid):
                continue
            self.seq = max(self.seq, int(sid.split("-")[0]))
            if ext == ".json" and sid + ".jpg" not in names:
                self._remove_files(sid)  # leftovers of a picture that was already recorded
            if ext != ".jpg":
                continue
            details = load_json(self._path(sid, ".json"), {}) or {}
            if details.get("done"):
                self._remove_files(sid)
                continue
            # A picture whose details are missing or damaged is still listed, with default settings.
            items[sid] = {"id": sid, "at": details.get("at", ""), "sharp": details.get("sharp"),
                          "dup": bool(details.get("dup")),
                          **self._clean({"box": details.get("box"), "condition": details.get("condition"),
                                         "finish": details.get("finish")})}
        self.items = dict(sorted(items.items(), key=lambda kv: int(kv[0].split("-")[0])))

    def _remove_files(self, sid):
        for ext in (".jpg", ".thumb.jpg", ".json"):
            try:
                retry_locked(lambda: os.remove(self._path(sid, ext)))
            except FileNotFoundError:
                pass
            except OSError as e:
                # Keep the .json (marked "done") so the picture isn't offered again; the next start retries.
                log("Could not delete a scan picture yet:", sid + ext, e)
                return

    def list(self):
        with self.lock:
            self._load()
            return list(self.items.values())

    def add(self, body):
        try:
            image = base64.b64decode(body.get("image") or "", validate=True)
            thumb = base64.b64decode(body.get("thumb") or "", validate=True)
        except (binascii.Error, ValueError, TypeError):
            raise ScanError("The picture was damaged on the way to the scanner program.")
        if image[:2] != b"\xff\xd8" or thumb[:2] != b"\xff\xd8":
            raise ScanError("The picture isn't a JPEG.")
        try:
            sharp = int(body.get("sharp"))
        except (TypeError, ValueError):
            sharp = None
        with self.lock:
            self._load()
            os.makedirs(self.folder, exist_ok=True)
            self.seq += 1
            now = datetime.now()
            sid = f"{self.seq:06d}-{now:%Y%m%d-%H%M%S}"
            item = {"id": sid, "at": now.strftime("%Y-%m-%d %H:%M:%S"), "sharp": sharp, "dup": bool(body.get("dup")),
                    **self._clean({"box": body.get("box"), "condition": body.get("condition"), "finish": body.get("finish")})}
            self._write_details(sid, item)
            self._write(sid, ".thumb.jpg", thumb)
            self._write(sid, ".jpg", image)  # last: a picture only counts once everything about it is saved
            self.items[sid] = item
            return dict(item)

    def update(self, ids, fields):
        """Change the box, condition or foil setting of some pictures (ids=None: all of them)."""
        fields = self._clean(fields)
        with self.lock:
            self._load()
            for sid in (list(self.items) if ids is None else ids):
                item = self.items.get(sid)
                if not item:
                    raise ScanError("That picture was already recorded or deleted.")
                new = {**item, **fields}
                if new != item:
                    self._write_details(sid, new)
                    self.items[sid] = new
            return list(self.items.values())

    def rename_box(self, old, new):
        with self.lock:
            self._load()
            ids = [sid for sid, it in self.items.items() if it["box"].casefold() == str(old or "").strip().casefold()]
            if ids:
                self.update(ids, {"box": new})

    def delete(self, sid):
        with self.lock:
            self._load()
            if sid not in self.items or sid in self.claimed:
                raise ScanError("That picture was already recorded or deleted.")
            self.finish(sid)

    def claim(self, sid):
        """Reserve a picture while its card is being recorded, so it can't be recorded twice."""
        with self.lock:
            self._load()
            if sid not in self.items or sid in self.claimed:
                raise ScanError("That picture was already recorded or deleted.")
            self.claimed.add(sid)

    def release(self, sid):
        with self.lock:
            self.claimed.discard(sid)

    def finish(self, sid):
        """Drop a picture (card recorded, or picture discarded). Marked as done first, so it can't come back
        after a restart if its files can't be deleted right now."""
        with self.lock:
            item = self.items.pop(sid, None)
            if item:
                try:
                    self._write_details(sid, {**item, "done": True})
                except OSError as e:
                    log("Could not mark a scan picture as recorded:", sid, e)
                self._remove_files(sid)

    def file(self, name):
        sid = name.split(".")[0]
        ext = name[len(sid):]
        if not SCAN_ID.match(sid) or ext not in (".jpg", ".thumb.jpg"):
            return None
        path = self._path(sid, ext)
        return path if os.path.isfile(path) else None


SCANS = Scans(SCANS_DIR)


def load_config():
    cfg = load_json(CONFIG_PATH, {}) or {}
    if not cfg.get("secret"):
        cfg["secret"] = secrets.token_urlsafe(18)
        save_json(CONFIG_PATH, cfg)
    cfg.setdefault("sheetUrl", "")
    return cfg


def csv_safe(v):
    s = "" if v is None else str(v)
    return "'" + s if s[:1] in ("=", "+", "-", "@") and not re.match(r"^-?\d+(\.\d+)?$", s) else s


def money_str(v):
    return f"{v:.2f}"


def csv_header():
    """Returns the CSV's column names, creating the file or upgrading an older layout first.
    An upgrade keeps every existing row (they get Quantity 1 and a Total) and saves a backup copy."""
    if not os.path.exists(CSV_PATH):
        with open(CSV_PATH, "w", newline="", encoding="utf-8-sig") as f:
            csv.writer(f).writerow(CSV_HEADERS)
        return list(CSV_HEADERS)
    with open(CSV_PATH, "r", newline="", encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))
    head = rows[0] if rows else []
    if all(h in head for h in CSV_HEADERS):
        return head
    index = {}
    for h in CSV_HEADERS:
        for name in [h] + CSV_ALIASES.get(h, []):
            if name in head:
                index[h] = head.index(name)
                break
    used = set(index.values())
    extra = [(i, h) for i, h in enumerate(head) if i not in used and h.strip()]  # the user's own columns: keep them
    new_head = list(CSV_HEADERS) + [h for _, h in extra]
    out = [new_head]
    for r in rows[1:]:
        if not any(c.strip() for c in r):
            continue
        get = lambda i: r[i] if i < len(r) else ""  # noqa: E731
        vals = {h: get(i) for h, i in index.items()}
        if "Quantity" not in index:
            vals["Quantity"] = "1"
        if "Total (USD)" not in index:
            try:
                vals["Total (USD)"] = money_str(int(vals.get("Quantity") or 1) * float(vals.get("Price (USD)") or ""))
            except ValueError:
                vals["Total (USD)"] = ""
        if "Price When Added" not in index:
            vals["Price When Added"] = vals.get("Price (USD)", "")
        out.append([vals.get(h, "") for h in CSV_HEADERS] + [get(i) for i, _ in extra])
    backup = os.path.join(DATA, f"collection-backup-{datetime.now():%Y%m%d-%H%M%S}.csv")
    with open(CSV_PATH, "rb") as src, open(backup, "wb") as dst:
        dst.write(src.read())
    tmp = CSV_PATH + ".tmp"
    with open(tmp, "w", newline="", encoding="utf-8-sig") as f:
        csv.writer(f).writerows(out)
    os.replace(tmp, CSV_PATH)
    log(f"Upgraded collection.csv to the new columns ({len(out) - 1} cards kept). Backup: {backup}")
    return new_head


CSV_LOCK = threading.RLock()  # adding a card and updating prices must not rewrite the file at the same time


def append_csv(row):
    values = {
        "Date Added": row.get("date"), "Game": row.get("gameLabel"), "Card Name": row.get("name"),
        "Set": row.get("set"), "Set Code": row.get("setCode"), "Card #": row.get("number"),
        "Rarity": row.get("rarity"), "Printing": row.get("printing"), "Condition": row.get("condition"),
        "Language": row.get("language"), "Box": row.get("box"), "Box ID": row.get("boxId"),
        "Color Identity": row.get("colorIdentity"), "Card Type": row.get("cardType"), "Subtype": row.get("subtype"),
        "Mana Value": row.get("manaValue"), "Quantity": row.get("quantity"), "Price (USD)": row.get("price"),
        "Total (USD)": row.get("total"), "Price When Added": row.get("price"), "TCGplayer Link": row.get("url"), "TCGplayer Product ID": row.get("productId"),
    }
    try:
        with CSV_LOCK:
            head = csv_header()
            with open(CSV_PATH, "a", newline="", encoding="utf-8-sig") as f:
                csv.writer(f).writerow([csv_safe(values.get(h, "")) for h in head])
    except PermissionError:
        raise RuntimeError("collection.csv is open in another program (Excel?). Close it and click Add again.")


def to_amount(s):
    """'$1,234.50' -> 1234.5, or '' if it isn't a price."""
    try:
        return float(re.sub(r"[$,\s]", "", s))
    except ValueError:
        return ""


def read_csv_rows():
    head = csv_header()
    with open(CSV_PATH, "r", newline="", encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))[1:]
    return head, [r + [""] * (len(head) - len(r)) for r in rows if any(c.strip() for c in r)]


def csv_cards():
    """The cards in collection.csv, in the same form as the sheet connector lists its rows."""
    head, rows = read_csv_rows()
    cards = []
    for n, r in enumerate(rows):
        get = lambda h: r[head.index(h)].strip()  # noqa: E731,B023
        qty = get("Quantity")
        card = {"row": n, "name": get("Card Name"), "set": get("Set"), "setCode": get("Set Code"), "number": get("Card #"),
                "boxId": get("Box ID"), "printing": get("Printing"), "condition": get("Condition"), "language": get("Language"),
                "productId": re.sub(r"\D", "", get("TCGplayer Product ID")), "quantity": int(qty) if qty.isdigit() else 1,
                "price": to_amount(get("Price (USD)")), "formula": False}
        if card["name"] or card["productId"]:
            cards.append(card)
    return cards


def update_csv(changes, by_row):
    """Writes new prices to collection.csv. by_row: the changes give its row numbers. Otherwise they come from the
    sheet, whose rows may be in another order, so each change goes to the row that fits best. Returns how many fit."""
    head, rows = read_csv_rows()
    cards = {c["row"]: c for c in csv_cards()}
    card = lambda c: (c["productId"], c["printing"], c["condition"])  # noqa: E731
    if by_row:
        steps = [lambda c, price: (c["row"], *card(c), price)]
    else:
        steps = [lambda c, price: (*card(c), c["boxId"], price), lambda c, price: (*card(c), c["boxId"]),
                 lambda c, price: (*card(c), price)]
    today, left, done = f"{datetime.now():%Y-%m-%d}", list(changes), 0
    for key in steps:
        free = defaultdict(list)
        for c in cards.values():
            free[key(c, c["price"])].append(c)
        rest = []
        for u in left:
            fits = free[key(u, u["old"])]
            if not fits:
                rest.append(u)
                continue
            c = fits.pop(0)
            del cards[c["row"]]
            r = rows[c["row"]]
            if not r[head.index("Price When Added")].strip() and not r[head.index("Price Updated")].strip():
                r[head.index("Price When Added")] = r[head.index("Price (USD)")]
            r[head.index("Price (USD)")] = money_str(u["price"])
            r[head.index("Total (USD)")] = money_str(c["quantity"] * u["price"])
            r[head.index("Price Updated")] = today
            done += 1
        left = rest
    if done:
        with open(CSV_PATH, "rb") as src, open(os.path.join(DATA, "collection-before-price-update.csv"), "wb") as dst:
            dst.write(src.read())
        tmp = CSV_PATH + ".tmp"
        with open(tmp, "w", newline="", encoding="utf-8-sig") as f:
            csv.writer(f).writerows([head] + rows)
        retry_locked(lambda: os.replace(tmp, CSV_PATH))
    return done


def sheet_action(body):
    """Asks the sheet connector for something newer than adding rows. "test" makes an older connector answer with its
    version only. Returns None if the connector has to be updated first."""
    cfg = load_config()
    res = http_post_json(cfg["sheetUrl"], {"secret": cfg["secret"], "test": True, **body}, timeout=300)
    if not res.get("ok"):
        raise RuntimeError(res.get("error") or "Google Sheet didn't accept the request.")
    SHEET_STATE["version"] = res.get("version") or 1
    return res if SHEET_STATE["version"] >= SHEET_CONNECTOR_VERSION else None


def recorded_cards():
    """Where the cards are kept ("sheet" or "csv") and all of them, or None if the connector has to be updated first."""
    if load_config().get("sheetUrl"):
        res = sheet_action({"action": "cards"})
        return "sheet", None if res is None else res["cards"]
    with CSV_LOCK:
        return "csv", csv_cards()


def current_prices():
    """Every recorded card with its saved price and today's. Changes nothing."""
    lookup = PriceLookup()
    source, cards = recorded_cards()
    if cards is None:
        return {"ok": False, "sheetOutdated": True}
    lookup.add_prices(cards)
    return {"ok": True, "source": source, "cards": cards, "failedSets": len(lookup.failed)}


def save_prices(source, changes):
    """Writes the prices the user agreed to: to the sheet if there is one, and to collection.csv."""
    if source != ("sheet" if load_config().get("sheetUrl") else "csv"):
        raise RuntimeError("The Google Sheet connection was changed in the meantime. Look up the prices again.")
    changes = [{"row": int(u["row"]), "productId": str(u["productId"]), "printing": str(u["printing"]), "condition": str(u["condition"]),
                "boxId": str(u.get("boxId") or ""), "old": u["old"] if u["old"] == "" else float(u["old"]),
                "price": round(float(u["price"]), 2)} for u in changes]
    if any(not 0 <= u["price"] < 1e7 for u in changes):
        raise ValueError("One of the new prices isn't a valid price.")
    result = {"ok": True, "updated": len(changes), "missed": 0}
    if source == "sheet":
        written, missed = [], 0
        for k in range(0, len(changes), 1000):  # Google stops a script that runs for too long
            part = changes[k:k + 1000]
            try:
                res = sheet_action({"action": "prices", "updates": part})
            except Exception as e:  # noqa: BLE001
                if not written:
                    raise
                result["sheetError"] = str(e)
                break
            if res is None:
                return {"ok": False, "sheetOutdated": True}
            gone = set(res["missed"])
            written += [u for u in part if u["row"] not in gone]
            missed += len(gone)
        changes = written
        result.update(updated=len(written), missed=missed)
    try:
        with CSV_LOCK:
            done = update_csv(changes, by_row=source == "csv")
        if source == "csv":
            result.update(updated=done, missed=len(changes) - done)
    except PermissionError:
        if source == "csv":
            raise RuntimeError("collection.csv is open in another program (Excel?). Close it and try again.")
        result["csvError"] = "collection.csv is open in another program (Excel?), so it still has the old prices."
    except Exception as e:  # noqa: BLE001
        if source == "csv":
            raise
        log("collection.csv prices not updated:", repr(e))
        result["csvError"] = f"collection.csv still has the old prices: {e}"
    return result


# --------------------------------------------------------------------------- export for Mana Pool
# Mana Pool's seller import wants TCGplayer's SKU, a number for one card in one printing, condition and language. The
# product number in the sheet only stands for the card. Mana Pool's public catalog, which needs no account, has both.

MANAPOOL_CONDITIONS = {"near mint": "NM", "lightly played": "LP", "moderately played": "MP", "heavily played": "HP",
                       "damaged": "DMG"}  # best first
MANAPOOL_PRINTINGS = {"normal": "NF", "foil": "FO", "foil etched": "EF"}
MANAPOOL_LANGUAGES = {"": "EN", "english": "EN", "japanese": "JA", "german": "DE", "french": "FR", "italian": "IT",
                      "spanish": "ES", "portuguese": "PT", "korean": "KO", "chinese (simplified)": "CS",
                      "chinese (traditional)": "CT", "russian": "RU"}


def manapool_catalog(field, ids, language):
    """Mana Pool's cards for these TCGplayer product numbers (tcgplayer_ids) or Scryfall numbers (scryfall_ids).
    It answers for one language at a time."""
    found, ids = defaultdict(list), sorted(i for i in ids if field != "tcgplayer_ids" or 0 < int(i) < 2 ** 31)

    def ask(k):  # it answers for 100 cards at a time
        query = urllib.parse.urlencode([(field, i) for i in ids[k:k + 100]] + [("languages", language)])
        return http_get_json(f"{MANAPOOL}?{query}")["data"]

    try:
        with ThreadPoolExecutor(3) as pool:
            answers = list(pool.map(ask, range(0, len(ids), 100)))
    except Exception as e:  # noqa: BLE001
        log("Mana Pool lookup failed:", repr(e))
        raise RuntimeError("Mana Pool's card list can't be reached right now. Check your internet connection and try again.")
    for cards in answers:
        for card in cards:
            keys = [card.get("tcgplayer_product_id")] if field == "tcgplayer_ids" else {card.get("scryfall_id"), *(card.get("scryfall_ids") or [])}
            for key in keys:
                found[str(key)].append(card)
    return found


def scryfall_id(card):
    """For cards without a product number (etched foils, rows typed by hand): found by set and number, if the name fits."""
    if not re.match(r"^\w{2,8}$", card["setCode"]) or not re.match(r"^[^/?#%\s]{1,10}$", card["number"]) or not card["name"]:
        return None
    try:
        c = http_get_json(f"{SCRYFALL}/cards/{urllib.parse.quote(card['setCode'].lower(), safe='')}/{urllib.parse.quote(card['number'], safe='')}")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise
    names = {norm(n) for n in [c["name"], *c["name"].split(" // "), *shown_names(c)]}
    return c["id"] if norm(card["name"]) in names else None


def manapool_listing(card, matches):
    """The listing on Mana Pool that fits a recorded card: its number and the lowest price there, or what is wrong."""
    condition = MANAPOOL_CONDITIONS.get(card["condition"].lower())
    printing = MANAPOOL_PRINTINGS.get(card["printing"].lower())
    language = MANAPOOL_LANGUAGES.get(card["language"].lower())
    for value, what in ((condition, "condition"), (printing, "printing"), (language, "language")):
        if not value:
            return {"problem": f"its {what} is \"{card[what]}\"" if card[what] else f"it has no {what}"}
    if not matches:
        return {"problem": "Mana Pool doesn't have it" + (f" in {card['language']}" if language != "EN" else "")}
    order = list(MANAPOOL_CONDITIONS.values())
    for match in matches:
        same = [v for v in match["variants"] if v["finish_id"] == printing and v["language_id"] == language and v.get("tcgplayer_sku_id")]
        mine = next((v for v in same if v["condition_id"] == condition), None)
        if mine:
            # A better copy for less money is competition too.
            lows = [v["low_price"] for v in same if v.get("low_price") and v.get("available_quantity")
                    and v["condition_id"] in order[:order.index(condition) + 1]]
            return {"sku": mine["tcgplayer_sku_id"], "low": min(lows) / 100 if lows else None, "theirName": match["name"]}
    kind = " ".join(x for x in (card["language"] if language != "EN" else "", card["printing"].lower()) if x)
    return {"problem": f"Mana Pool doesn't have a {kind} version"}


def manapool_export():
    """Every recorded Magic card with its listing number and the lowest price on Mana Pool. Changes nothing."""
    other_games = PriceLookup().where
    source, cards = recorded_cards()
    if cards is None:
        return {"ok": False, "sheetOutdated": True}
    magic = [c for c in cards if not c["productId"] or int(c["productId"]) not in other_games]
    by_language, asked = defaultdict(list), {}
    for c in magic:
        by_language[MANAPOOL_LANGUAGES.get(c["language"].lower(), "EN")].append(c)
        c["box"] = Boxes.name_of(c["boxId"])
    for language, group in by_language.items():
        found = manapool_catalog("tcgplayer_ids", {c["productId"] for c in group if c["productId"]}, language)
        left = []
        for c in group:
            if found.get(c["productId"]):
                c.update(manapool_listing(c, found[c["productId"]]))
                continue
            left.append((c, key := (c["setCode"], c["number"], c["name"])))
            if key not in asked:
                try:
                    asked[key] = scryfall_id(c)
                except Exception as e:  # noqa: BLE001
                    log("Scryfall lookup failed:", repr(e))
                    asked[key] = "failed"
        found = manapool_catalog("scryfall_ids", {asked[key] for _, key in left} - {None, "failed"}, language)
        for c, key in left:
            c.update({"problem": "it couldn't be looked up just now"} if asked[key] == "failed" else manapool_listing(c, found.get(asked[key])))
    return {"ok": True, "source": source, "cards": magic, "otherGames": len(cards) - len(magic)}


def apps_script_source(secret):
    with open(APPS_SCRIPT_TEMPLATE, "r", encoding="utf-8") as f:
        return f.read().replace("__SCANNER_SECRET__", secret)


# --------------------------------------------------------------------------- web server

POKEMON = PokemonIndex()
MTG = MtgIndex()
DIGIMON = DigimonIndex()
ONEPIECE = OnePieceIndex()
GAMES = {"pokemon": POKEMON, "mtg": MTG, "digimon": DIGIMON, "onepiece": ONEPIECE}
GAME_LABELS = {"pokemon": "Pokémon", "mtg": "Magic: The Gathering", "digimon": "Digimon Card Game",
               "onepiece": "One Piece Card Game"}
CONTENT_TYPES = {".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
                 ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon"}


class Handler(BaseHTTPRequestHandler):
    server_version = "TCGScanner/1.0"

    def log_message(self, fmt, *args):  # quieter console
        if "/api/" in (args[0] if args else ""):
            log(self.command, self.path.split("?")[0])

    # -- helpers
    def _allowed(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        if host not in ("localhost", "127.0.0.1"):
            return False
        origin = self.headers.get("Origin")
        if origin and not re.match(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$", origin):
            return False
        return True

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        data = body if isinstance(body, bytes) else (json.dumps(body) if not isinstance(body, str) else body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _body(self, limit=2_000_000):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("request too large")
        return json.loads(self.rfile.read(n).decode("utf-8") or "{}")

    # -- routes
    def do_GET(self):
        if not self._allowed():
            return self._send(403, {"error": "forbidden"})
        url = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
        try:
            if url.path == "/api/status":
                cfg = load_config()
                return self._send(200, {
                    "app": "tcg-scanner",
                    "build": APP_BUILD,
                    **{game: {"state": ix.state, "message": ix.message, "progress": getattr(ix, "progress", None)}
                       for game, ix in GAMES.items()},
                    "sheetConfigured": bool(cfg.get("sheetUrl")),
                    "sheetOutdated": bool(cfg.get("sheetUrl")) and SHEET_STATE["version"] is not None
                    and SHEET_STATE["version"] < SHEET_CONNECTOR_VERSION,
                    "csvPath": CSV_PATH,
                })
            if url.path == "/api/prices":
                rows = prices_for(q.get("cat"), q.get("gid"), q.get("pid"), q.get("etchedPid") or None)
                return self._send(200, {"prices": rows, "source": "TCGplayer Market Price (daily, via tcgcsv.com)"})
            if url.path == "/api/search":
                game = q.get("game", "pokemon")
                if game in ("mtg", "digimon", "onepiece"):
                    cands = GAMES[game].search(q.get("q", ""), q.get("number") or None, q.get("set") or None)
                else:
                    cands = POKEMON.search(q.get("q", ""), q.get("number") or None, q.get("language") or None)
                return self._send(200, {"candidates": cands})
            if url.path == "/api/config":
                cfg = load_config()
                return self._send(200, {"sheetUrl": cfg.get("sheetUrl", ""), "secret": cfg["secret"]})
            if url.path == "/api/boxes":
                try:
                    return self._send(200, BOXES.state())
                except BoxError as e:
                    return self._send(500, {"error": str(e)})
            if url.path == "/api/scans":
                return self._send(200, {"scans": SCANS.list(), "folder": SCANS_DIR})
            if url.path.startswith("/scans/"):
                full = SCANS.file(url.path[len("/scans/"):])
                if not full:
                    return self._send(404, {"error": "not found"})
                with open(full, "rb") as f:
                    return self._send(200, f.read(), "image/jpeg")
            if url.path == "/apps-script.gs":
                return self._send(200, apps_script_source(load_config()["secret"]), "text/plain; charset=utf-8")
            return self._static(url.path)
        except Exception as e:  # noqa: BLE001
            log("GET error", url.path, repr(e))
            return self._send(500, {"error": str(e)})

    def do_POST(self):
        if not self._allowed():
            return self._send(403, {"error": "forbidden"})
        path = urllib.parse.urlparse(self.path).path
        try:
            body = self._body(24_000_000 if path in ("/api/scans", "/api/save-prices") else 2_000_000)
            if path == "/api/identify":
                # top/bottom: the top and bottom edges of the card. band: the name bar of a Digimon card.
                # low: the name of a One Piece card. codes: the corners where those two print their code.
                # type: the type line of a Magic card, only sent when the page took a closer look. mid: the text box.
                read = {k: body.get(k) or [] for k in ("top", "bottom", "band", "low", "codes", "type", "mid")}
                game = body.get("game") or "auto"
                blurry = bool(body.get("blurry"))
                if game not in GAMES:
                    game = guess_game(read)
                if game == "mtg":
                    result = MTG.identify(read["top"], read["bottom"], blurry=blurry, type_lines=read["type"], quick=bool(body.get("quick")),
                                          mid_lines=read["mid"], name=body.get("name"), spot=bool(body.get("spot")))
                elif game == "digimon":
                    result = DIGIMON.identify(read["band"], read["codes"] + read["bottom"], blurry=blurry)
                elif game == "onepiece":
                    result = ONEPIECE.identify(read["low"], read["codes"] + read["bottom"], blurry=blurry)
                else:
                    result = POKEMON.identify(read["top"], read["bottom"], body.get("language"), blurry=blurry)
                return self._send(200, result)
            if path == "/api/add":
                return self._send(200, self._add(body.get("row") or {}))
            if path == "/api/boxes":
                try:
                    res = BOXES.change(body)
                    if body.get("action") == "update" and "newName" in body:
                        # Pictures waiting for review follow the box to its new name.
                        SCANS.rename_box(body.get("name"), str(body.get("newName")))
                    return self._send(200, res)
                except BoxError as e:
                    return self._send(400, {"error": str(e)})
            if path.startswith("/api/scans"):
                try:
                    if path == "/api/scans":
                        return self._send(200, {"ok": True, "scan": SCANS.add(body)})
                    if path == "/api/scans/update":
                        ids = None if body.get("all") is True else [str(body.get("id") or "")]
                        return self._send(200, {"ok": True, "scans": SCANS.update(ids, body)})
                    if path == "/api/scans/delete":
                        SCANS.delete(str(body.get("id") or ""))
                        return self._send(200, {"ok": True})
                except ScanError as e:
                    return self._send(400, {"error": str(e)})
            if path == "/api/shutdown":
                # A newer copy of the scanner was started and asks this one to hand over the port.
                self._send(200, {"ok": True})
                self.server.handed_over = True
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return None
            if path == "/api/config":
                cfg = load_config()
                url = (body.get("sheetUrl") or "").strip()
                if url and not re.match(r"^https://script\.google\.com/macros/s/[\w-]+/exec$", url):
                    return self._send(400, {"error": "That doesn't look like an Apps Script web app URL. It should start with https://script.google.com/macros/s/ and end with /exec"})
                cfg["sheetUrl"] = url
                save_json(CONFIG_PATH, cfg)
                SHEET_STATE["version"] = None
                return self._send(200, {"ok": True})
            if path == "/api/current-prices":
                return self._send(200, current_prices())
            if path == "/api/manapool":
                return self._send(200, manapool_export())
            if path == "/api/save-prices":
                return self._send(200, save_prices(body.get("source"), body.get("changes") or []))
            if path == "/api/test-sheet":
                cfg = load_config()
                if not cfg.get("sheetUrl"):
                    return self._send(200, {"ok": False, "error": "No web app URL saved yet."})
                try:
                    res = http_post_json(cfg["sheetUrl"], {"secret": cfg["secret"], "test": True})
                except Exception as e:  # noqa: BLE001
                    return self._send(200, {"ok": False, "error": str(e)})
                if res.get("ok"):
                    SHEET_STATE["version"] = res.get("version") or 1
                    res["outdated"] = SHEET_STATE["version"] < SHEET_CONNECTOR_VERSION
                return self._send(200, res)
            return self._send(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001
            log("POST error", path, repr(e))
            return self._send(500, {"error": str(e)})

    def _add(self, row):
        """Record a card. For a rapid-scan picture (scanId), the picture is used up by it."""
        sid = str(row.get("scanId") or "")
        if not sid:
            return self._add_row(row)
        try:
            SCANS.claim(sid)
        except ScanError as e:
            return {"ok": False, "scanGone": True, "error": str(e)}
        try:
            return self._add_row(row, saved=lambda: SCANS.finish(sid))
        finally:
            SCANS.release(sid)

    def _add_row(self, row, saved=lambda: None):
        clean = {k: (str(row.get(k)).strip() if row.get(k) is not None else "") for k in (
            "game", "name", "set", "setCode", "number", "rarity", "printing", "condition", "language", "price", "url",
            "productId", "colorIdentity", "cardType", "subtype", "manaValue", "box")}
        if not clean["name"]:
            return {"ok": False, "error": "Card name is empty."}
        try:
            clean["price"] = f"{float(clean['price'].replace('$', '').replace(',', '')):.2f}" if clean["price"] else ""
        except ValueError:
            return {"ok": False, "error": "Price must be a number."}
        if clean["manaValue"]:
            try:
                mv = float(clean["manaValue"])
                clean["manaValue"] = str(int(mv)) if mv.is_integer() else str(mv)
            except ValueError:
                return {"ok": False, "error": "Mana value must be a number (or blank)."}
        try:
            qty = int(str(row.get("quantity") or "1").strip())
        except ValueError:
            return {"ok": False, "error": "Quantity must be a whole number."}
        if not 1 <= qty <= 9999:
            return {"ok": False, "error": "Quantity must be between 1 and 9999."}
        clean["quantity"] = qty
        clean["total"] = money_str(qty * float(clean["price"])) if clean["price"] else ""
        clean["gameLabel"] = GAME_LABELS.get(clean["game"], clean["game"])
        clean["date"] = datetime.now().strftime("%Y-%m-%d %H:%M")
        result = {"ok": True, "csv": True, "sheet": False}
        if clean["box"]:
            def write(box_name, box_id):
                clean["box"], clean["boxId"] = box_name, box_id
                append_csv(clean)
            try:
                result["boxId"], result["boxes"] = BOXES.assign(clean["box"], qty, write)
            except BoxError as e:
                return {"ok": False, "error": str(e)}
        else:
            clean["boxId"] = ""
            append_csv(clean)
        saved()  # it's in collection.csv now; the sheet can still fail or be slow
        cfg = load_config()
        if cfg.get("sheetUrl"):
            try:
                res = http_post_json(cfg["sheetUrl"], {"secret": cfg["secret"], "row": clean})
                if res.get("ok"):
                    result["sheet"] = True
                    result["sheetRow"] = res.get("row")
                    SHEET_STATE["version"] = res.get("version") or 1
                    result["sheetOutdated"] = SHEET_STATE["version"] < SHEET_ROWS_VERSION
                else:
                    result["sheetError"] = res.get("error") or "Google Sheet rejected the row."
            except Exception as e:  # noqa: BLE001
                result["sheetError"] = str(e)
        return result

    def _static(self, path):
        if path == "/":
            path = "/index.html"
        full = os.path.normpath(os.path.join(STATIC, path.lstrip("/")))
        if not full.startswith(STATIC) or not os.path.isfile(full):
            return self._send(404, {"error": "not found"})
        with open(full, "rb") as f:
            data = f.read()
        return self._send(200, data, CONTENT_TYPES.get(os.path.splitext(full)[1], "application/octet-stream"))


def check_sheet_connector():
    """Ask the Google Sheet connector which version it is, so an outdated one shows up before cards are added."""
    cfg = load_config()
    if not cfg.get("sheetUrl"):
        return
    try:
        res = http_post_json(cfg["sheetUrl"], {"secret": cfg["secret"], "test": True})
        if res.get("ok"):
            SHEET_STATE["version"] = res.get("version") or 1
            if SHEET_STATE["version"] < SHEET_CONNECTOR_VERSION:
                log("Your Google Sheet connector is out of date: open Settings in the scanner to update it.")
    except Exception as e:  # noqa: BLE001
        log("Could not reach the Google Sheet connector:", e)


class ScannerServer(ThreadingHTTPServer):
    # On Windows, SO_REUSEADDR lets a second program listen on a port that is already taken, and the first one
    # keeps answering, so an old scanner window would silently serve the new page. Without it, the second copy
    # gets "address in use" and can deal with the first one (see claim_port).
    allow_reuse_address = os.name != "nt"
    daemon_threads = True
    handed_over = False


def local_request(method, path, timeout=3):
    """Talk to whatever is listening on our port. Returns (status, json-or-None)."""
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method,
                                 data=b"{}" if method == "POST" else None,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return res.status, json.loads(res.read().decode("utf-8") or "null")
    except urllib.error.HTTPError as e:
        return e.code, None
    except Exception:  # noqa: BLE001
        return None, None


def claim_port():
    """Start listening. If an earlier copy of the scanner is still running, ask it to stop and take over."""
    try:
        return ScannerServer(("127.0.0.1", PORT), Handler)
    except OSError:
        pass
    code, status = local_request("GET", "/api/status")
    is_scanner = isinstance(status, dict) and "pokemon" in status and "mtg" in status
    if not is_scanner:
        log(f"Port {PORT} is being used by another program, so the scanner can't start.")
        log("Close that program, or set the environment variable TCG_SCANNER_PORT to another number (for example 8770).")
        return None
    if not status.get("build"):
        log("An older copy of the scanner is still running in another window, so this one can't start.")
        log('Close every "TCG Card Scanner" window (the black windows), then double-click Start Scanner.bat again.')
        return None
    log("The scanner was already running. Restarting it with this copy...")
    local_request("POST", "/api/shutdown")
    for _ in range(50):
        time.sleep(0.2)
        try:
            return ScannerServer(("127.0.0.1", PORT), Handler)
        except OSError:
            pass
    log('The scanner that was already running did not stop. Close every "TCG Card Scanner" window, then start it again.')
    return None


def main():
    load_config()
    server = claim_port()
    if server is None:
        sys.exit(1)
    for index in GAMES.values():
        index.start()
    threading.Thread(target=check_sheet_connector, daemon=True).start()
    url = f"http://localhost:{PORT}"
    log(f"TCG Card Scanner running at {url}  (close this window to stop it)")
    if "--no-browser" not in sys.argv:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    server.server_close()
    if server.handed_over:
        log("The scanner was started again from another window, so this copy stopped. You can close this window.")


if __name__ == "__main__":
    main()
