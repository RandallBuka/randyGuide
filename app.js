(() => {
  const BASE = (() => {
    const scripts = document.getElementsByTagName("script");
    for (let i = scripts.length - 1; i >= 0; i -= 1) {
      const src = scripts[i].src || "";
      if (src.includes("app.js")) {
        return new URL(".", src).pathname;
      }
    }
    const path = location.pathname;
    if (path.endsWith("/")) return path;
    return path.replace(/\/[^/]*$/, "/");
  })();

  function url(path) {
    return `${BASE}${String(path).replace(/^\//, "")}`;
  }

  const state = {
    data: null,
    places: [],
    activeIcons: new Set(),
    activeLayers: new Set(),
    activeTags: new Set(),
    query: "",
    map: null,
    layer: null,
    canvasRenderer: null,
    markerMode: null, // "canvas" | "icon"
    markersByKey: new Map(),
    searchMarker: null,
    locate: {
      watchId: null,
      marker: null,
      circle: null,
      accuracy: null,
      filter: null,
      bias: null,
      moving: false,
      bestAccuracy: null,
      goodFixAt: 0,
      following: false,
      firstFix: false,
      seeking: false,
      denied: false,
      button: null,
      resumeOnVisible: false,
    },
    contentHash: null,
    pollTimer: null,
    renderTimer: null,
    mapMoving: false,
    renderRunning: false,
    renderPending: false,
    loading: false,
    hasSyncApi: null,
  };

  const ICON_COLORS = {
    "red-pin": "#DB4436",
    "purple-flag": "#8E24AA",
    "yellow-eye": "#F9A825",
    restaurant: "#F9A825",
    dollar: "#F9A825",
    cocktail: "#F9A825",
    other: "#607D8B",
    "route-pin": "#DB4436",
  };

  // Content-based collections. New pins are included automatically when their
  // title or notes match — nothing is stored on the place besides a cache of
  // which collections it currently belongs to.
  const COLLECTION_DEFS = [
    {
      key: "national-park",
      label: "National Parks",
      match: (place) => /national park/i.test(place.n || ""),
    },
    {
      key: "bib-gourmand",
      label: "Bib Gourmands",
      testBracket: /bib\s+gourmand/i,
    },
    {
      key: "michelin-1",
      label: "One-Star Michelins",
      match: (place, brackets) =>
        brackets.some((b) => michelinStarLevel(b, ["one", "1"])),
    },
    {
      key: "michelin-2",
      label: "Two-Star Michelins",
      match: (place, brackets) =>
        brackets.some((b) => michelinStarLevel(b, ["two", "2"])),
    },
    {
      key: "michelin-3",
      label: "Three-Star Michelins",
      match: (place, brackets) =>
        brackets.some((b) => michelinStarLevel(b, ["three", "3"])),
    },
    {
      key: "ddd",
      label: "Diners, Drive-Ins, & Dives",
      testBracket: /\bddd\b/i,
    },
    {
      key: "cooks-tour",
      label: "Anthony Bourdain: A Cook's Tour",
      testBracket: /cook['’]?s\s+tour/i,
    },
    {
      key: "no-reservations",
      label: "Anthony Bourdain: No Reservations",
      testBracket: /no\s+reservations/i,
    },
    {
      key: "the-layover",
      label: "Anthony Bourdain: The Layover",
      testBracket: /the\s+layover/i,
    },
    {
      key: "atlas-obscura",
      label: "Atlas Obscura",
      testBracket: /atlas\s+obscura/i,
    },
  ];

  function noteBrackets(notes) {
    const out = [];
    const re = /\[([^[\]]*)\]/g;
    let match;
    while ((match = re.exec(notes || ""))) {
      const inner = match[1].trim();
      if (!inner) continue;
      // Long quoted writeups can mention Michelin without being a star tag
      if (inner.startsWith('"') || inner.startsWith("'") || inner.length > 80) {
        continue;
      }
      out.push(inner);
    }
    return out;
  }

  function michelinStarLevel(bracket, names) {
    const text = String(bracket).toLowerCase();
    if (!text.includes("michelin")) return false;
    return names.some((name) => {
      const star = `${name}[\\s-]*stars?`;
      const flipped = `stars?[\\s-]*${name}`;
      const split = `${name}[\\s-]+michelin[\\s-]+stars?`;
      return new RegExp(`(?:${star}|${flipped}|${split})`).test(text);
    });
  }

  function matchingCollectionKeys(place) {
    const brackets = noteBrackets(place.d || "");
    const keys = [];
    for (const def of COLLECTION_DEFS) {
      if (typeof def.match === "function") {
        if (def.match(place, brackets)) keys.push(def.key);
      } else if (def.testBracket && brackets.some((b) => def.testBracket.test(b))) {
        keys.push(def.key);
      }
    }
    return keys;
  }

  function annotatePlaceTags(place) {
    place._tags = matchingCollectionKeys(place);
  }

  function collectionItems(places) {
    const counts = Object.fromEntries(COLLECTION_DEFS.map((d) => [d.key, 0]));
    for (const place of places || []) {
      for (const key of place._tags || []) {
        if (key in counts) counts[key] += 1;
      }
    }
    return COLLECTION_DEFS.map((def) => ({
      key: def.key,
      label: def.label,
      count: counts[def.key],
    }));
  }

  const preparedIconUrls = new Map();
  const leafletIconCache = new Map();
  let didFitInitialView = false;

  const els = {
    iconFilters: document.getElementById("icon-filters"),
    layerFilters: document.getElementById("layer-filters"),
    tagFilters: document.getElementById("tag-filters"),
    search: document.getElementById("search"),
    guideSearchResults: document.getElementById("guide-search-results"),
    placeSearch: document.getElementById("place-search"),
    placeSearchClear: document.getElementById("place-search-clear"),
    placeSearchResults: document.getElementById("place-search-results"),
    status: document.getElementById("status"),
    syncStatus: document.getElementById("sync-status"),
    syncNow: document.getElementById("sync-now"),
    syncHint: document.getElementById("sync-hint"),
    loading: document.getElementById("loading"),
    sidebar: document.getElementById("sidebar"),
    sidebarToggle: document.getElementById("sidebar-toggle"),
    sidebarClose: document.getElementById("sidebar-close"),
    sidebarBackdrop: document.getElementById("sidebar-backdrop"),
  };

  function setLoading(on, label = "Loading places…") {
    state.loading = on;
    els.loading.hidden = !on;
    const span = els.loading.querySelector("span");
    if (span) span.textContent = label;
  }

  function escapeHtml(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function iconMeta(key) {
    return state.data?.icons.find((i) => i.key === key);
  }

  function layerMeta(key) {
    return state.data?.layers.find((l) => l.key === key);
  }

  function formatWhen(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }

  function updateSyncStatus(meta) {
    if (!meta) {
      els.syncStatus.textContent =
        "Sync status unavailable (is server.py running?)";
      return;
    }
    if (meta.syncing) {
      els.syncStatus.textContent = "Syncing from Google My Maps…";
      return;
    }
    if (meta.ok === false) {
      els.syncStatus.textContent = `Sync error: ${meta.lastError || "unknown"}`;
      return;
    }
    const when = formatWhen(meta.lastSyncedAt || meta.lastCheckedAt);
    if (meta.lastSyncedAt) {
      els.syncStatus.textContent = when
        ? `Last synced ${when}`
        : "Synced with Google My Maps";
    } else if (when) {
      els.syncStatus.textContent = `Last checked ${when}`;
    } else {
      els.syncStatus.textContent = "Waiting for first sync…";
    }
  }

  function markerStyle(iconKey) {
    const color = ICON_COLORS[iconKey] || ICON_COLORS.other;
    return {
      radius: 8,
      color: "#ffffff",
      weight: 2,
      fillColor: color,
      fillOpacity: 0.95,
    };
  }

  function knockoutBlack(iconUrl) {
    const resolved = url(iconUrl);
    if (preparedIconUrls.has(resolved)) return preparedIconUrls.get(resolved);

    const promise = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth || 32;
          canvas.height = img.naturalHeight || 32;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const data = imageData.data;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i] < 28 && data[i + 1] < 28 && data[i + 2] < 28) {
              data[i + 3] = 0;
            }
          }
          ctx.putImageData(imageData, 0, 0);
          resolve(canvas.toDataURL("image/png"));
        } catch {
          resolve(resolved);
        }
      };
      img.onerror = () => resolve(resolved);
      img.src = resolved;
    });

    preparedIconUrls.set(resolved, promise);
    return promise;
  }

  async function getLeafletIcon(iconKey) {
    if (leafletIconCache.has(iconKey)) return leafletIconCache.get(iconKey);

    const meta = iconMeta(iconKey) || {
      iconUrl: "icons/503-wht-blank_maps.png",
      tint: false,
    };
    const src = await knockoutBlack(meta.iconUrl);
    const tintClass = meta.tint ? " tint" : "";
    const icon = L.divIcon({
      className: "rg-marker",
      html: `<img class="rg-pin${tintClass}" src="${src}" alt="" width="28" height="28" />`,
      iconSize: [28, 36],
      iconAnchor: [14, 34],
      popupAnchor: [0, -28],
    });
    leafletIconCache.set(iconKey, icon);
    return icon;
  }

  async function ensureIconsReady() {
    if (!state.data?.icons?.length) return;
    await Promise.all(state.data.icons.map((i) => getLeafletIcon(i.key)));
  }

  function venueSubtitle(place) {
    const desc = (place.d || "").trim();
    const name = (place.n || "").trim();

    // Descriptions often look like: "-Queen City Exchange [notes]"
    const bullet = desc.match(/^[+\-–—•]\s*([^\n\r]+)/);
    if (bullet) {
      let title = bullet[1].replace(/\s*\[.*?\]\s*/g, " ").trim();
      title = title.replace(/\s{2,}/g, " ").trim();
      if (title.length > 2 && title.toLowerCase() !== name.toLowerCase()) {
        return title;
      }
    }

    if (desc) {
      const first = desc
        .split(/\n/)[0]
        .replace(/^[+\-–—•]\s*/, "")
        .replace(/\s*\[.*?\]\s*/g, " ")
        .trim();
      if (first.length > 2 && first.toLowerCase() !== name.toLowerCase()) {
        return first;
      }
    }

    return "";
  }

  function notesText(place) {
    return (place.d || "").trim();
  }

  function looksLikeNotesList(inner) {
    const t = String(inner || "").trim();
    if (!t) return false;
    // Nested lists are marked with +/- bullets, not commas alone
    if (/^[+\-–—•]/.test(t)) return true;
    if (/[\s,|\n(][+\-–—•]/.test(t)) return true;
    return false;
  }

  function isNotesBulletAt(src, i, depth, brackets) {
    if (depth !== 0 || brackets !== 0) return false;
    const ch = src[i];
    if (!"+-–—•".includes(ch)) return false;
    // Only a bullet at string start or after a list separator/whitespace.
    // Mid-word hyphens must stay in the name (Honey-Chipotle, All-American).
    if (i === 0) return true;
    return /[\s,|\n(]/.test(src[i - 1]);
  }

  function splitNotesTopLevel(text) {
    const items = [];
    let cur = "";
    let depth = 0;
    let brackets = 0;
    const src = String(text || "");
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i];
      if (ch === "[") brackets += 1;
      else if (ch === "]") brackets = Math.max(0, brackets - 1);
      else if (ch === "(") depth += 1;
      else if (ch === ")") depth = Math.max(0, depth - 1);

      if (isNotesBulletAt(src, i, depth, brackets) && cur.trim()) {
        items.push(cur.replace(/[,|\s]+$/g, "").trim());
        cur = ch;
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) items.push(cur.replace(/[,|\s]+$/g, "").trim());
    return items;
  }

  function parseNotesItem(raw) {
    let str = String(raw || "").trim();
    if (!str) return null;

    let status = null;
    const statusMatch = str.match(/^([+\-–—•])\s*/);
    if (statusMatch) {
      const mark = statusMatch[1];
      status = mark === "+" ? "plus" : mark === "•" ? "dot" : "minus";
      str = str.slice(statusMatch[0].length).trim();
    }

    const parenGroups = [];
    let depth = 0;
    let start = -1;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      if (ch === "(") {
        if (depth === 0) start = i;
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          parenGroups.push({
            start,
            end: i,
            inner: str.slice(start + 1, i),
          });
          start = -1;
        }
      }
    }

    const listGroups = parenGroups.filter((g) => looksLikeNotesList(g.inner));
    let label = str;
    const children = [];

    if (listGroups.length) {
      label = str.slice(0, listGroups[0].start).trim();
      const after = str.slice(listGroups[listGroups.length - 1].end + 1).trim();
      for (const group of listGroups) {
        for (const child of parseNotesList(group.inner)) children.push(child);
      }
      if (after) label = `${label} ${after}`.trim();
    }

    if (!label && !children.length) return null;
    return { status, label: label || "Untitled", children };
  }

  function parseNotesList(text) {
    return splitNotesTopLevel(text)
      .map(parseNotesItem)
      .filter(Boolean);
  }

  function formatNotesLabel(label, query = "") {
    let out = "";
    const re = /\[(.*?)\]/g;
    let last = 0;
    let match;
    while ((match = re.exec(label))) {
      out += highlightNotesText(label.slice(last, match.index), query);
      out += `<span class="notes-annote">[${highlightNotesText(match[1], query)}]</span>`;
      last = match.index + match[0].length;
    }
    out += highlightNotesText(label.slice(last), query);
    return out;
  }

  function renderNotesTree(items, depth = 0, query = "") {
    if (!items.length) return "";
    const listClass = depth === 0 ? "notes-list" : "notes-list nested";
    let html = `<ul class="${listClass}">`;
    for (const item of items) {
      const statusClass = item.status ? ` status-${item.status}` : "";
      const labelClass =
        depth === 0 ? "notes-label outer" : "notes-label inner";
      html += `<li class="notes-item${statusClass}">`;
      html += `<span class="${labelClass}">${formatNotesLabel(item.label, query)}</span>`;
      if (item.children.length) {
        html += renderNotesTree(item.children, depth + 1, query);
      }
      html += `</li>`;
    }
    html += `</ul>`;
    return html;
  }

  function formatNotesHtml(notes, query = "") {
    const items = parseNotesList(notes);
    if (!items.length) {
      return `<p class="desc notes-plain">${highlightNotesText(notes, query)}</p>`;
    }
    // Single plain line with no list markers / nesting — keep compact
    if (
      items.length === 1 &&
      !items[0].children.length &&
      !items[0].status &&
      !notes.includes(",") &&
      !notes.includes("(")
    ) {
      return `<p class="desc notes-plain">${formatNotesLabel(items[0].label, query)}</p>`;
    }
    return `<div class="desc notes-formatted">${renderNotesTree(items, 0, query)}</div>`;
  }

  function countTopLevelNotesItems(text) {
    return splitNotesTopLevel(text).filter((s) => s.trim()).length;
  }

  function looksLikeVenueWriteup(notes) {
    const d = notes || "";
    if (/\["[^"]{40,}"\]/.test(d)) return true;
    if (
      /\[(?:DDD|No Reservations|Cook'?s Tour|The Layover|Parts Unknown|Michelin|Uncharted|Last Meals|Bib Gourmand)/i.test(
        d
      )
    ) {
      return true;
    }
    return false;
  }

  // Pins that are catalogs / regions (not a single addressable venue).
  // Kept intentionally strict — country names like "France" are reused by
  // thousands of specific venues, so those are NOT auto-detected.
  function isNotesOnlyPin(place) {
    const name = (place.n || "").trim();
    const notes = (place.d || "").trim();

    // US A/B1/E-F food indexes across the plains
    if (/^United States \(([A-Z]\d*|[A-Z]-[A-Z])\)$/.test(name)) return true;

    // Nested state indexes, e.g. United States (Ohio) (A-M)
    if (/^United States \([^)]+\) \([A-Z](?:-[A-Z])?\)$/.test(name)) return true;

    // Letter-range indexes, e.g. Italy (A-H), Italy (I-P), Italy (Q-Z)
    if (/^.+ \([A-Z]-[A-Z]\)$/.test(name)) return true;

    // Trailing Coffee / Drinks markers at the end of the US index row
    if (
      name === "United States" &&
      place.lat > 39.74 &&
      place.lat < 39.77 &&
      place.lng > -100.5 &&
      place.lng < -99.2
    ) {
      return true;
    }

    // Italy (Tuscany) / Italy (Lazio) style regional food lists — only when
    // Notes are clearly a multi-item catalog, not a short venue note.
    const italyRegion = name.match(/^Italy \((.+)\)$/i);
    if (italyRegion) {
      const sub = italyRegion[1];
      if (/^[A-Z](?:-[A-Z])?$/.test(sub)) return true; // A-H already covered
      if (
        countTopLevelNotesItems(notes) >= 4 &&
        !looksLikeVenueWriteup(notes)
      ) {
        return true;
      }
    }

    return false;
  }

  function mapsCoordUrl(place) {
    return `https://www.google.com/maps?q=${place.lat},${place.lng}`;
  }

  function popupHtml(place) {
    const layer = layerMeta(place.layer)?.label || place.layer;
    const icon = iconMeta(place.icon)?.label || place.icon;
    const heading = (place.n || "").trim() || "Untitled";
    const venue = venueSubtitle(place);
    const notes = notesText(place);
    const notesOnly = isNotesOnlyPin(place);

    const notesBlock = notes
      ? `<section class="rg-block notes${notesOnly ? " notes-expanded" : ""}" data-raw-notes="${encodeURIComponent(notes)}">
           <h4 class="block-label">Notes</h4>
           <div class="notes-search" hidden>
             <input
               type="search"
               class="js-notes-search"
               placeholder="Search notes…"
               aria-label="Search notes"
               autocomplete="off"
               enterkeyhint="search"
             />
           </div>
           <div class="desc-scroll">
             ${formatNotesHtml(notes)}
           </div>
         </section>`
      : "";

    const detailsBlock = notesOnly
      ? ""
      : `<section class="rg-block details">
          <h4 class="block-label">Details</h4>
          <p class="address js-address">Looking up address…</p>
          <div class="details-facts js-facts" hidden></div>
          <p class="details-hint">Phone, website, hours, and reviews open in Google Maps.</p>
          <p class="maps-link">
            <a class="js-maps-link" href="${mapsCoordUrl(place)}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a>
          </p>
        </section>`;

    return `
      <div class="rg-popup${notesOnly ? " notes-only" : ""}" data-lat="${place.lat}" data-lng="${place.lng}" data-heading="${escapeHtml(heading)}" data-venue="${escapeHtml(venue)}" data-notes-only="${notesOnly ? "1" : "0"}">
        <p class="meta">${escapeHtml(layer)} · ${escapeHtml(icon)}</p>
        <h3 class="title">${escapeHtml(heading)}</h3>

        ${notesBlock}

        ${detailsBlock}
      </div>
    `;
  }

  const addressCache = new Map();

  function formatNominatimAddress(data) {
    if (!data) return "";
    const a = data.address || {};
    const street = [a.house_number, a.road || a.pedestrian || a.footway || a.path]
      .filter(Boolean)
      .join(" ");
    const parts = [
      street,
      a.neighbourhood || a.suburb || a.quarter,
      a.city || a.town || a.village || a.municipality || a.county,
      a.state || a.region || a.province,
      a.postcode,
      a.country,
    ].filter(Boolean);

    const uniq = [];
    for (const part of parts) {
      if (!uniq.length || uniq[uniq.length - 1].toLowerCase() !== part.toLowerCase()) {
        uniq.push(part);
      }
    }
    if (uniq.length) return uniq.join(", ");
    return data.display_name || "";
  }

  function formatBigDataAddress(data) {
    if (!data) return "";
    const admin = (data.localityInfo?.administrative || [])
      .slice()
      .sort((a, b) => (b.adminLevel || 0) - (a.adminLevel || 0))
      .map((x) => x.name)
      .filter(Boolean);

    const parts = [
      admin[0],
      data.locality,
      data.city,
      data.principalSubdivision,
      data.postcode,
      data.countryName,
    ].filter(Boolean);

    const uniq = [];
    for (const part of parts) {
      if (!uniq.length || uniq[uniq.length - 1].toLowerCase() !== part.toLowerCase()) {
        uniq.push(part);
      }
    }
    return uniq.join(", ");
  }

  function renderFact(label, value, href) {
    if (!value) return "";
    const content = href
      ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>`
      : escapeHtml(value);
    return `<div class="fact"><span class="fact-label">${escapeHtml(label)}</span><span class="fact-value">${content}</span></div>`;
  }

  async function lookupPlaceDetails(lat, lng) {
    const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
    if (addressCache.has(key)) return addressCache.get(key);

    let result = { address: "", phone: "", website: "", osmName: "" };

    try {
      const nomUrl =
        `https://nominatim.openstreetmap.org/reverse` +
        `?format=jsonv2&lat=${lat}&lon=${lng}&addressdetails=1&extratags=1&namedetails=1&zoom=18`;
      const res = await fetch(nomUrl, { headers: { Accept: "application/json" } });
      if (res.ok) {
        const data = await res.json();
        result.address = formatNominatimAddress(data);
        result.osmName = data.name || data.namedetails?.name || "";
        const tags = data.extratags || {};
        result.phone = tags.phone || tags["contact:phone"] || "";
        result.website = tags.website || tags["contact:website"] || tags.url || "";
      }
    } catch {
      // fall through
    }

    if (!result.address) {
      try {
        const bdcUrl =
          `https://api.bigdatacloud.net/data/reverse-geocode-client` +
          `?latitude=${lat}&longitude=${lng}&localityLanguage=en`;
        const res = await fetch(bdcUrl);
        if (res.ok) {
          const data = await res.json();
          result.address = formatBigDataAddress(data);
        }
      } catch {
        // fall through
      }
    }

    if (!result.address) {
      result.address = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    }

    addressCache.set(key, result);
    return result;
  }

  async function fillAddress(popupRoot) {
    const wrap = popupRoot?.closest?.(".rg-popup") || popupRoot;
    if (!wrap) return;
    const addressEl = wrap.querySelector(".js-address");
    const factsEl = wrap.querySelector(".js-facts");
    const mapsLink = wrap.querySelector(".js-maps-link");
    const lat = Number(wrap.getAttribute("data-lat"));
    const lng = Number(wrap.getAttribute("data-lng"));
    const venue = wrap.getAttribute("data-venue") || "";
    const heading = wrap.getAttribute("data-heading") || "";

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      if (addressEl) addressEl.hidden = true;
      return;
    }

    if (addressEl) {
      addressEl.hidden = false;
      addressEl.textContent = "Looking up address…";
    }

    const details = await lookupPlaceDetails(lat, lng);
    if (!wrap.isConnected) return;

    if (addressEl) addressEl.textContent = details.address;

    if (factsEl) {
      const html = [
        renderFact("Phone", details.phone, details.phone ? `tel:${details.phone}` : ""),
        renderFact("Website", details.website ? details.website.replace(/^https?:\/\//, "") : "", details.website),
      ]
        .filter(Boolean)
        .join("");
      factsEl.innerHTML = html;
      factsEl.hidden = !html;
    }

    if (mapsLink) {
      const q = encodeURIComponent(
        [venue, heading, details.address].filter(Boolean).join(" ")
      );
      mapsLink.href = `https://www.google.com/maps/search/?api=1&query=${q}`;
    }
  }

  function highlightNotesText(text, query) {
    if (!query) return escapeHtml(text);
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    let out = "";
    let i = 0;
    while (i < text.length) {
      const idx = lower.indexOf(q, i);
      if (idx === -1) {
        out += escapeHtml(text.slice(i));
        break;
      }
      out += escapeHtml(text.slice(i, idx));
      out += `<mark>${escapeHtml(text.slice(idx, idx + query.length))}</mark>`;
      i = idx + query.length;
    }
    return out;
  }

  function setupNotesSearch(root) {
    const section = root.querySelector(".rg-block.notes");
    const scroll = root.querySelector(".desc-scroll");
    const searchWrap = root.querySelector(".notes-search");
    const input = root.querySelector(".js-notes-search");
    if (!section || !scroll || !searchWrap || !input) return;

    let original = scroll.textContent || "";
    const encoded = section.getAttribute("data-raw-notes");
    if (encoded) {
      try {
        original = decodeURIComponent(encoded);
      } catch {
        // keep textContent fallback
      }
    }
    const wired = searchWrap.dataset.wired === "1";

    const renderNotes = (query = "") => {
      scroll.innerHTML = formatNotesHtml(original, query);
    };

    const syncVisibility = () => {
      const needsScroll = scroll.scrollHeight > scroll.clientHeight + 1;
      searchWrap.hidden = !needsScroll;
      if (!needsScroll && input.value) {
        input.value = "";
        renderNotes("");
      }
    };

    // Popup size settles over a couple frames
    requestAnimationFrame(() => {
      syncVisibility();
      requestAnimationFrame(syncVisibility);
    });

    if (wired) return;
    searchWrap.dataset.wired = "1";

    input.addEventListener("input", () => {
      const q = input.value.trim();
      renderNotes(q);
      const first = scroll.querySelector("mark");
      if (first) {
        const markRect = first.getBoundingClientRect();
        const scrollRect = scroll.getBoundingClientRect();
        const nextTop =
          scroll.scrollTop +
          (markRect.top - scrollRect.top) -
          scroll.clientHeight / 3;
        scroll.scrollTo({ top: Math.max(0, nextTop), behavior: "smooth" });
      }
    });

    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
    });
  }

  function bindPlacePopup(marker, place) {
    const notesOnly = isNotesOnlyPin(place);
    marker.bindPopup(() => popupHtml(place), {
      maxWidth: notesOnly ? 340 : 300,
      autoPan: true,
      autoPanPadding: [40, 40],
      // Keep popup alive if map nudges while opening
      closeOnClick: true,
    });
    marker.on("popupopen", (e) => {
      const node = e.popup.getElement();
      const root = node?.querySelector(".rg-popup");
      if (!root) return;
      setupNotesSearch(root);
      if (root.getAttribute("data-notes-only") === "1") return;
      fillAddress(root);
    });
  }

  function placeKey(place) {
    if (place._id != null) return `id:${place._id}`;
    return `${place.icon}|${place.layer}|${place.lat}|${place.lng}|${place.n}`;
  }

  function matchesCollectionFilters(place) {
    // Collections default on. Turning one off hides every pin in it.
    // A pin in two collections is hidden if either is off. Untagged pins stay.
    const tags = place._tags || [];
    for (const key of tags) {
      if (!state.activeTags.has(key)) return false;
    }
    return true;
  }

  function matchesFilters(place, q) {
    if (!state.activeIcons.has(place.icon)) return false;
    if (!state.activeLayers.has(place.layer)) return false;
    if (!matchesCollectionFilters(place)) return false;
    if (!q) return true;
    return `${place.n}\n${place.d}`.toLowerCase().includes(q);
  }

  function filteredPlaces() {
    const q = state.query.trim().toLowerCase();
    const out = [];
    for (const place of state.places) {
      if (matchesFilters(place, q)) out.push(place);
    }
    return out;
  }

  function clearAllMarkers() {
    if (state.layer) state.layer.clearLayers();
    state.markersByKey.clear();
  }

  function scheduleRender({ immediate = false } = {}) {
    clearTimeout(state.renderTimer);
    const run = () => {
      renderVisibleMarkers().catch((err) => console.error(err));
    };
    if (immediate) {
      run();
      return;
    }
    state.renderTimer = setTimeout(run, 40);
  }

  function getDevicePosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error("Geolocation unavailable"));
        return;
      }
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: false,
        timeout: 4500,
        maximumAge: 5 * 60 * 1000,
      });
    });
  }

  function regionZoomForAccuracy(meters) {
    if (!Number.isFinite(meters)) return 8;
    if (meters > 80_000) return 6;
    if (meters > 30_000) return 7;
    if (meters < 5_000) return 9;
    return 8;
  }

  async function fitInitialView() {
    if (didFitInitialView || !state.map || !state.places.length) return;
    didFitInitialView = true;

    try {
      const pos = await getDevicePosition();
      const { latitude, longitude, accuracy } = pos.coords;
      if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
        state.map.setView(
          [latitude, longitude],
          regionZoomForAccuracy(accuracy),
          { animate: false }
        );
        return;
      }
    } catch {
      // Permission denied, timeout, or unavailable — fall back below
    }

    const matched = filteredPlaces();
    if (!matched.length) return;
    const latLngs = matched.map((p) => [p.lat, p.lng]);
    const bounds = L.latLngBounds(latLngs);
    if (!bounds.isValid()) return;
    state.map.fitBounds(bounds.pad(0.08), { maxZoom: 5, animate: false });
  }

  const LOCATE_PANE = "rg-locate";

  const LOCATE_ICON_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 8.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8Zm8.94 2.4A9.01 9.01 0 0 0 13 3.06V1h-2v2.06A9.01 9.01 0 0 0 3.06 11H1v2h2.06A9.01 9.01 0 0 0 11 20.94V23h2v-2.06A9.01 9.01 0 0 0 20.94 13H23v-2h-2.06ZM12 19a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z"/></svg>`;

  // Metres/second of assumed movement — how fast the smoothing lets go of an
  // old estimate. Standing still wants a tiny value so GPS noise can't wander
  // the dot; walking wants a loose one so the dot keeps up.
  const LOCATE_DRIFT_STILL = 0.6;
  const LOCATE_DRIFT_MOVING = 4;
  const LOCATE_WORST_ACCURACY = 600;

  function streetZoomForAccuracy(meters) {
    if (!Number.isFinite(meters)) return 15;
    if (meters > 2_000) return 12;
    if (meters > 500) return 14;
    return 17;
  }

  // Is the phone actually moving? Noise pulls the raw fix around the estimate
  // in random directions, so its running average stays near zero; real walking
  // pulls it the same way every time. A reported speed beats guessing, but it's
  // often missing indoors, which is exactly where the noise is worst.
  function updateMovementGuess(lat, lng, prev, speed, accuracy) {
    const loc = state.locate;
    if (Number.isFinite(speed) && speed >= 0) {
      loc.moving = speed > 0.7;
      return loc.moving;
    }

    const north = (lat - prev.lat) * 111_320;
    const east = (lng - prev.lng) * 111_320 * Math.cos((lat * Math.PI) / 180);
    const bias = loc.bias || { north: 0, east: 0 };
    bias.north = bias.north * 0.65 + north * 0.35;
    bias.east = bias.east * 0.65 + east * 0.35;
    loc.bias = bias;

    // The bar scales with the fix's own accuracy, since noisier fixes swing
    // further, and it drops once moving so the dot doesn't flap between modes.
    const pull = Math.hypot(bias.north, bias.east);
    const trigger = Math.max(4, accuracy * 0.5);
    loc.moving = pull > (loc.moving ? trigger * 0.5 : trigger);
    return loc.moving;
  }

  // Accuracy-weighted smoothing (a 1-D Kalman filter per axis). A phone
  // interleaves tight GPS fixes with coarse Wi-Fi/cell ones; weighting each
  // fix by its own accuracy keeps the bad ones from dragging the dot down the
  // street, and costs a handful of multiplications per fix.
  function smoothLocationFix(lat, lng, accuracy, time, speed) {
    const loc = state.locate;
    const variance = accuracy * accuracy;
    const prev = loc.filter;

    if (!prev) {
      loc.bias = null;
      loc.filter = { lat, lng, variance, time };
      return loc.filter;
    }

    const moving = updateMovementGuess(lat, lng, prev, speed, accuracy);
    const drift = moving ? LOCATE_DRIFT_MOVING : LOCATE_DRIFT_STILL;
    const dt = Math.max(0, time - prev.time);
    const grown = prev.variance + (dt * drift * drift) / 1000;

    // A fix well outside the current estimate is real movement (or the old
    // estimate was wrong) — restart rather than crawling there over a minute.
    const jump = state.map.distance([prev.lat, prev.lng], [lat, lng]);
    if (jump > accuracy + Math.sqrt(grown) + 150) {
      loc.bias = null;
      loc.filter = { lat, lng, variance, time };
      return loc.filter;
    }

    const gain = grown / (grown + variance);
    prev.lat += gain * (lat - prev.lat);
    prev.lng += gain * (lng - prev.lng);
    prev.variance = (1 - gain) * grown;
    prev.time = time;
    return prev;
  }

  function shouldIgnoreFix(accuracy, time) {
    const loc = state.locate;
    if (accuracy > LOCATE_WORST_ACCURACY && loc.marker) return true;
    // Don't let a coarse network fix undo a recent precise one.
    const sinceGood = time - (loc.goodFixAt || 0);
    return (
      loc.bestAccuracy != null &&
      sinceGood < 20_000 &&
      accuracy > loc.bestAccuracy * 4 + 30
    );
  }

  function updateLocateButton() {
    const btn = state.locate.button;
    if (!btn) return;
    const { marker, following, seeking, denied } = state.locate;
    const mode = seeking
      ? "seeking"
      : following
        ? "following"
        : marker
          ? "on"
          : "off";
    btn.dataset.state = mode;
    btn.setAttribute("aria-pressed", following ? "true" : "false");
    btn.title = denied
      ? "Location blocked — allow it in your browser settings"
      : mode === "following"
        ? "Stop showing my location"
        : mode === "on"
          ? "Recenter on my location"
          : "Show my location";
  }

  function followLocation(latlng, accuracy) {
    const map = state.map;
    if (!map || state.mapMoving) return;
    const loc = state.locate;

    if (loc.firstFix) {
      loc.firstFix = false;
      const zoom = Math.max(map.getZoom(), streetZoomForAccuracy(accuracy));
      map.setView(latlng, zoom, { animate: true });
      return;
    }

    // Recenter only once the dot drifts out of the middle of the screen, so a
    // walking user doesn't trigger a marker pass on every GPS tick.
    const size = map.getSize();
    const pt = map.latLngToContainerPoint(latlng);
    const padX = size.x * 0.3;
    const padY = size.y * 0.3;
    const outside =
      pt.x < padX ||
      pt.x > size.x - padX ||
      pt.y < padY ||
      pt.y > size.y - padY;
    if (outside) map.panTo(latlng, { animate: true });
  }

  function drawLocation(pos) {
    if (!state.map) return;
    const { latitude, longitude, accuracy } = pos.coords || {};
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

    const loc = state.locate;
    const reported = Number.isFinite(accuracy) ? Math.max(accuracy, 1) : 100;
    const time = pos.timestamp || Date.now();
    if (shouldIgnoreFix(reported, time)) return;

    const fix = smoothLocationFix(
      latitude,
      longitude,
      reported,
      time,
      pos.coords.speed
    );
    const latlng = L.latLng(fix.lat, fix.lng);
    const radius = Math.max(Math.sqrt(fix.variance), 5);

    if (loc.bestAccuracy == null || reported <= loc.bestAccuracy) {
      loc.bestAccuracy = reported;
    }
    if (reported <= 40) loc.goodFixAt = time;
    loc.accuracy = radius;
    loc.seeking = false;
    loc.denied = false;

    if (!loc.marker) {
      loc.circle = L.circle(latlng, {
        pane: LOCATE_PANE,
        radius,
        interactive: false,
        color: "#1a73e8",
        weight: 1,
        opacity: 0.35,
        fillColor: "#1a73e8",
        fillOpacity: 0.14,
      }).addTo(state.map);
      loc.marker = L.marker(latlng, {
        pane: LOCATE_PANE,
        interactive: false,
        keyboard: false,
        icon: L.divIcon({
          className: "rg-locate-marker",
          html: `<span class="rg-locate-pulse"></span><span class="rg-locate-dot"></span>`,
          iconSize: [26, 26],
          iconAnchor: [13, 13],
        }),
      }).addTo(state.map);
    } else {
      // Move only for shifts bigger than the leftover noise, so standing still
      // looks parked instead of crawling. The threshold stays well inside the
      // accuracy circle, so it can't cost real precision.
      const shift = state.map.distance(loc.marker.getLatLng(), latlng);
      const deadband = loc.moving ? 1 : Math.min(Math.max(radius * 0.4, 3), 6);
      const shown = loc.circle.getRadius();
      const resize = Math.abs(radius - shown) > Math.max(shown * 0.25, 3);

      if (shift < deadband) {
        if (resize) loc.circle.setRadius(radius);
        updateLocateButton();
        return;
      }

      loc.marker.setLatLng(latlng);
      loc.circle.setLatLng(latlng);
      if (resize) loc.circle.setRadius(radius);
    }

    updateLocateButton();
    if (loc.following) followLocation(latlng, radius);
  }

  function onLocationError(err) {
    const loc = state.locate;
    loc.seeking = false;
    loc.following = false;
    if (err && err.code === 1) {
      loc.denied = true;
      stopLocationWatch({ keepDot: false });
    }
    updateLocateButton();
  }

  function startLocationWatch({ follow = true } = {}) {
    if (!navigator.geolocation) return;
    const loc = state.locate;

    if (loc.watchId != null) {
      loc.following = follow;
      if (follow && loc.marker) {
        loc.firstFix = true;
        followLocation(loc.marker.getLatLng(), loc.accuracy);
      }
      updateLocateButton();
      return;
    }

    loc.following = follow;
    loc.firstFix = follow;
    loc.seeking = !loc.marker;
    updateLocateButton();

    loc.watchId = navigator.geolocation.watchPosition(
      drawLocation,
      onLocationError,
      // maximumAge 0: never reuse a stale cached fix, which is usually the
      // coarse network one that puts you on the next street over.
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 0 }
    );
  }

  function stopLocationWatch({ keepDot = false } = {}) {
    const loc = state.locate;
    if (loc.watchId != null) {
      navigator.geolocation.clearWatch(loc.watchId);
      loc.watchId = null;
    }
    loc.following = false;
    loc.firstFix = false;
    loc.seeking = false;
    if (!keepDot) {
      if (loc.marker) state.map?.removeLayer(loc.marker);
      if (loc.circle) state.map?.removeLayer(loc.circle);
      loc.marker = null;
      loc.circle = null;
      loc.accuracy = null;
      loc.filter = null;
      loc.bias = null;
      loc.moving = false;
      loc.bestAccuracy = null;
      loc.goodFixAt = 0;
    }
    updateLocateButton();
  }

  function toggleLocation() {
    const loc = state.locate;
    if (loc.following) {
      stopLocationWatch();
      return;
    }
    startLocationWatch({ follow: true });
  }

  // Returning visitors who already granted permission get the dot back without
  // a prompt; everyone else pays nothing until they tap the button.
  async function maybeAutoStartLocation() {
    if (!navigator.geolocation || !navigator.permissions?.query) return;
    try {
      const status = await navigator.permissions.query({ name: "geolocation" });
      if (status.state !== "granted") return;
      startLocationWatch({ follow: false });
    } catch {
      // Older Safari can't query the geolocation permission — stay opt-in
    }
  }

  function addLocateControl() {
    const control = L.control({ position: "bottomright" });
    control.onAdd = () => {
      const btn = L.DomUtil.create("button", "rg-locate-btn");
      btn.type = "button";
      btn.innerHTML = LOCATE_ICON_SVG;
      btn.setAttribute("aria-label", "Show my location");
      L.DomEvent.disableClickPropagation(btn);
      L.DomEvent.on(btn, "click", (e) => {
        L.DomEvent.stop(e);
        toggleLocation();
      });
      state.locate.button = btn;
      updateLocateButton();
      return btn;
    };
    control.addTo(state.map);
  }

  function wireLocationTracking() {
    state.map.createPane(LOCATE_PANE).style.pointerEvents = "none";
    state.map.getPane(LOCATE_PANE).style.zIndex = 450;
    addLocateControl();

    // Dragging by hand means "let me look around" — keep the dot, drop follow.
    state.map.on("dragstart", () => {
      if (!state.locate.following) return;
      state.locate.following = false;
      updateLocateButton();
    });

    document.addEventListener("visibilitychange", () => {
      const loc = state.locate;
      if (document.hidden) {
        if (loc.watchId == null) return;
        loc.resumeOnVisible = true;
        stopLocationWatch({ keepDot: true });
        return;
      }
      if (!loc.resumeOnVisible) return;
      loc.resumeOnVisible = false;
      startLocationWatch({ follow: false });
    });
  }

  async function applyPlacesData(data) {
    preserveFiltersAgainst(data);
    state.data = data;
    state.places = data.places;
    // Stable ids so every place gets its own marker (no key collisions)
    for (let i = 0; i < state.places.length; i += 1) {
      state.places[i]._id = i;
      annotatePlaceTags(state.places[i]);
    }
    leafletIconCache.clear();
    preparedIconUrls.clear();
    clearAllMarkers();
    state.markerMode = null;
    renderFilterList(els.iconFilters, data.icons, "icon");
    renderFilterList(els.layerFilters, data.layers, "layer");
    renderFilterList(els.tagFilters, collectionItems(state.places), "tag");
    await ensureIconsReady();
    await fitInitialView();
    scheduleRender({ immediate: true });
  }

  function preferCanvasMarkers(zoom, count) {
    // DOM image pins get too heavy once thousands are on screen; canvas draws all of them.
    return count > 450 || zoom < 8;
  }

  function canvasMarkerForPlace(place) {
    const zoom = state.map.getZoom();
    const radius = zoom < 4 ? 3 : zoom < 6 ? 4 : zoom < 9 ? 5 : 6;
    return L.circleMarker([place.lat, place.lng], {
      renderer: state.canvasRenderer,
      radius,
      color: "#ffffff",
      weight: 1,
      fillColor: ICON_COLORS[place.icon] || "#607D8B",
      fillOpacity: 0.92,
      opacity: 1,
    });
  }

  async function iconMarkerForPlace(place) {
    const icon = await getLeafletIcon(place.icon);
    return L.marker([place.lat, place.lng], {
      icon,
      keyboard: false,
      riseOnHover: true,
    });
  }

  async function renderVisibleMarkers() {
    if (!state.map || !state.layer || !state.data) return;

    // Don't start a new pass mid-gesture; an in-flight pass is allowed to finish
    if (state.mapMoving) {
      state.renderPending = true;
      return;
    }
    if (state.renderRunning) {
      state.renderPending = true;
      return;
    }

    state.renderRunning = true;
    state.renderPending = false;

    try {
      const matched = filteredPlaces();
      const zoom = state.map.getZoom();
      // Slight pad so edge pins aren't clipped by the viewport
      const bounds = state.map.getBounds().pad(0.25);

      const shouldShow = new Map();
      for (const place of matched) {
        if (!Number.isFinite(place.lat) || !Number.isFinite(place.lng)) continue;
        if (bounds.contains([place.lat, place.lng])) {
          shouldShow.set(placeKey(place), place);
        }
      }

      const nextMode = preferCanvasMarkers(zoom, shouldShow.size)
        ? "canvas"
        : "icon";
      if (state.markerMode && state.markerMode !== nextMode) {
        clearAllMarkers();
      }
      state.markerMode = nextMode;

      // Drop markers that left the view / no longer match filters.
      // Never remove a marker with an open popup (auto-pan would otherwise close it).
      for (const [key, marker] of [...state.markersByKey.entries()]) {
        if (shouldShow.has(key)) continue;
        if (marker.isPopupOpen()) continue;
        state.layer.removeLayer(marker);
        state.markersByKey.delete(key);
      }

      const toAdd = [];
      for (const [key, place] of shouldShow) {
        if (!state.markersByKey.has(key)) toAdd.push([key, place]);
      }

      if (nextMode === "icon") {
        const iconKeys = [...new Set(toAdd.map(([, p]) => p.icon))];
        await Promise.all(iconKeys.map((k) => getLeafletIcon(k)));
      }

      // Finish this full pass even if the user starts panning — moveend will reconcile.
      const CHUNK = nextMode === "canvas" ? 400 : 80;
      for (let i = 0; i < toAdd.length; i += CHUNK) {
        const chunk = toAdd.slice(i, i + CHUNK);
        for (const [key, place] of chunk) {
          if (state.markersByKey.has(key)) continue;
          const marker =
            nextMode === "canvas"
              ? canvasMarkerForPlace(place)
              : await iconMarkerForPlace(place);
          bindPlacePopup(marker, place);
          state.layer.addLayer(marker);
          state.markersByKey.set(key, marker);
        }
        if (i + CHUNK < toAdd.length) {
          await new Promise((r) => requestAnimationFrame(r));
        }
      }

      els.status.textContent = `${matched.length.toLocaleString()} of ${state.data.count.toLocaleString()} match filters · ${shouldShow.size.toLocaleString()} in view`;
    } finally {
      state.renderRunning = false;
      if (state.renderPending && !state.mapMoving) {
        state.renderPending = false;
        scheduleRender({ immediate: true });
      }
    }
  }

  function renderFilterList(container, items, kind) {
    if (!container) return;
    container.innerHTML = "";
    for (const item of items) {
      const id = `${kind}-${item.key}`;
      const label = document.createElement("label");
      label.className = "filter-item";
      label.htmlFor = id;

      const input = document.createElement("input");
      input.type = "checkbox";
      input.id = id;
      input.checked =
        kind === "icon"
          ? state.activeIcons.has(item.key)
          : kind === "tag"
            ? state.activeTags.has(item.key)
            : state.activeLayers.has(item.key);
      input.addEventListener("change", () => {
        const set =
          kind === "icon"
            ? state.activeIcons
            : kind === "tag"
              ? state.activeTags
              : state.activeLayers;
        if (input.checked) set.add(item.key);
        else set.delete(item.key);
        // Deferred so the checkbox UI paints before a heavy marker pass
        scheduleRender();
      });

      const text = document.createElement("span");
      text.className = "label";

      if (kind === "icon") {
        const swatch = document.createElement("span");
        swatch.className = `swatch${item.tint ? " tint" : ""}`;
        swatch.style.background = ICON_COLORS[item.key] || "#1c1915";
        if (item.iconUrl) {
          const img = document.createElement("img");
          img.src = item.iconUrl;
          img.alt = "";
          swatch.appendChild(img);
        }
        text.appendChild(swatch);
      }

      const name = document.createElement("span");
      name.textContent = item.label;
      text.appendChild(name);

      const count = document.createElement("span");
      count.className = "count";
      count.textContent = item.count.toLocaleString();

      label.append(input, text, count);
      container.appendChild(label);
    }
  }

  function setAll(kind, on) {
    if (kind === "icons") {
      state.activeIcons = new Set(
        on ? state.data.icons.map((i) => i.key) : []
      );
      renderFilterList(els.iconFilters, state.data.icons, "icon");
    } else if (kind === "tags") {
      state.activeTags = new Set(on ? COLLECTION_DEFS.map((d) => d.key) : []);
      renderFilterList(
        els.tagFilters,
        collectionItems(state.places),
        "tag"
      );
    } else {
      state.activeLayers = new Set(
        on ? state.data.layers.map((l) => l.key) : []
      );
      renderFilterList(els.layerFilters, state.data.layers, "layer");
    }
    scheduleRender();
  }

  function preserveFiltersAgainst(nextData) {
    const iconKeys = new Set(nextData.icons.map((i) => i.key));
    const layerKeys = new Set(nextData.layers.map((l) => l.key));

    if (!state.data) {
      state.activeIcons = new Set(iconKeys);
      state.activeLayers = new Set(layerKeys);
      state.activeTags = new Set(COLLECTION_DEFS.map((d) => d.key));
      return;
    }

    const tagKeys = new Set(COLLECTION_DEFS.map((d) => d.key));
    state.activeTags = new Set(
      [...state.activeTags].filter((k) => tagKeys.has(k))
    );

    const prevIconKeys = new Set(state.data.icons.map((i) => i.key));
    const prevLayerKeys = new Set(state.data.layers.map((l) => l.key));

    const nextIcons = new Set(
      [...state.activeIcons].filter((k) => iconKeys.has(k))
    );
    for (const key of iconKeys) {
      if (!prevIconKeys.has(key)) nextIcons.add(key);
    }
    if (nextIcons.size === 0) {
      for (const key of iconKeys) nextIcons.add(key);
    }

    const nextLayers = new Set(
      [...state.activeLayers].filter((k) => layerKeys.has(k))
    );
    for (const key of layerKeys) {
      if (!prevLayerKeys.has(key)) nextLayers.add(key);
    }
    if (nextLayers.size === 0) {
      for (const key of layerKeys) nextLayers.add(key);
    }

    state.activeIcons = nextIcons;
    state.activeLayers = nextLayers;
  }

  async function loadPlaces() {
    if (state.loading) return;
    setLoading(true, "Loading places…");
    els.status.textContent = "Downloading place data…";

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60_000);
      let res;
      try {
        res = await fetch(url(`data/places.json?t=${Date.now()}`), {
          cache: "no-store",
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
      if (!res.ok) {
        throw new Error(`Failed to load places.json (${res.status})`);
      }

      setLoading(true, "Parsing places…");
      els.status.textContent = "Parsing place data…";
      const text = await res.text();
      // Yield so the overlay can paint before the JSON parse blocks the main thread
      await new Promise((r) => setTimeout(r, 20));
      const data = JSON.parse(text);
      await applyPlacesData(data);
    } finally {
      setLoading(false);
    }
  }

  async function fetchMeta() {
    const res = await fetch(url(`api/sync-meta?t=${Date.now()}`), {
      cache: "no-store",
    });
    if (!res.ok) throw new Error("meta unavailable");
    return res.json();
  }

  function enableStaticHostingMode() {
    state.hasSyncApi = false;
    if (els.syncNow) els.syncNow.hidden = false;
    if (els.syncHint) {
      els.syncHint.textContent =
        "Sync now re-pulls the live Google My Map in this browser. GitHub also refreshes about every 6 hours.";
    }
    els.syncStatus.textContent = "Online edition — tap Sync now to refresh";
  }

  async function detectSyncApi() {
    try {
      const res = await fetch(url(`api/sync-meta?t=${Date.now()}`), {
        cache: "no-store",
      });
      if (!res.ok) {
        enableStaticHostingMode();
        return false;
      }
      state.hasSyncApi = true;
      if (els.syncNow) els.syncNow.hidden = false;
      if (els.syncHint) {
        els.syncHint.textContent =
          "Sync now re-pulls from Google My Maps. Auto-checks continue while this server is running.";
      }
      return true;
    } catch {
      enableStaticHostingMode();
      return false;
    }
  }

  async function syncFromGoogleInBrowser() {
    if (!window.RandyGuideKml?.pullLiveMap) {
      throw new Error("Live sync script failed to load");
    }
    els.syncStatus.textContent = "Downloading Google My Map…";
    const data = await window.RandyGuideKml.pullLiveMap();
    if (!data?.places?.length) {
      throw new Error("My Map download contained no places");
    }
    await applyPlacesData(data);
    els.syncStatus.textContent = `Synced just now · ${data.count.toLocaleString()} places`;
  }

  async function checkForUpdates() {
    if (!state.hasSyncApi) return;
    try {
      const meta = await fetchMeta();
      updateSyncStatus(meta);

      if (
        meta.contentHash &&
        state.contentHash &&
        meta.contentHash !== state.contentHash &&
        !state.loading
      ) {
        els.syncStatus.textContent = "Update found — refreshing map…";
        await loadPlaces();
        state.contentHash = meta.contentHash;
        updateSyncStatus(await fetchMeta().catch(() => meta));
      } else if (meta.contentHash && !state.contentHash) {
        state.contentHash = meta.contentHash;
      }
    } catch {
      enableStaticHostingMode();
    }
  }

  async function syncNow() {
    if (state.loading) return;
    els.syncNow.disabled = true;
    els.syncStatus.textContent = "Syncing from Google My Maps…";
    setLoading(true, "Syncing from My Maps…");
    try {
      if (state.hasSyncApi) {
        const res = await fetch(url("api/sync"), { method: "POST" });
        const meta = await res.json();
        if (!res.ok || meta.ok === false) {
          throw new Error(meta.lastError || "Sync failed");
        }
        setLoading(false);
        if (meta.changed || meta.contentHash !== state.contentHash) {
          await loadPlaces();
        }
        state.contentHash = meta.contentHash || state.contentHash;
        updateSyncStatus(meta);
      } else {
        await syncFromGoogleInBrowser();
        setLoading(false);
      }
    } catch (err) {
      console.error(err);
      els.syncStatus.textContent = `Sync failed: ${err.message || err}`;
      setLoading(false);
    } finally {
      els.syncNow.disabled = false;
    }
  }

  function startPolling() {
    const tick = async () => {
      await checkForUpdates();
      state.pollTimer = setTimeout(tick, 30_000);
    };
    // Delay first poll so it doesn't race the initial load
    state.pollTimer = setTimeout(tick, 15_000);
  }

  function wireActions() {
    document.querySelectorAll("[data-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.getAttribute("data-action");
        if (action === "icons-all") setAll("icons", true);
        if (action === "icons-none") setAll("icons", false);
        if (action === "layers-all") setAll("layers", true);
        if (action === "layers-none") setAll("layers", false);
        if (action === "tags-all") setAll("tags", true);
        if (action === "tags-none") setAll("tags", false);
      });
    });

    wireGuideSearch();
    wirePlaceSearch();
    wireSidebar();

    els.syncNow.addEventListener("click", () => {
      syncNow();
    });
  }

  function setSidebarOpen(open) {
    if (!els.sidebar) return;
    els.sidebar.classList.toggle("open", open);
    els.sidebarToggle?.setAttribute("aria-expanded", String(open));
    if (els.sidebarBackdrop) {
      els.sidebarBackdrop.hidden = !open;
      els.sidebarBackdrop.classList.toggle("open", open);
      els.sidebarBackdrop.setAttribute("aria-hidden", String(!open));
    }
    document.body.classList.toggle("sidebar-open", open);
  }

  function wireSidebar() {
    els.sidebarToggle?.addEventListener("click", (e) => {
      e.stopPropagation();
      setSidebarOpen(!els.sidebar.classList.contains("open"));
    });

    els.sidebarClose?.addEventListener("click", () => {
      setSidebarOpen(false);
    });

    els.sidebarBackdrop?.addEventListener("click", () => {
      setSidebarOpen(false);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && els.sidebar?.classList.contains("open")) {
        setSidebarOpen(false);
      }
    });

    // Tap/click the map (or anywhere outside the drawer) closes filters
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!els.sidebar?.classList.contains("open")) return;
        const t = e.target;
        if (els.sidebar.contains(t)) return;
        if (els.sidebarToggle?.contains(t)) return;
        if (els.sidebarClose?.contains(t)) return;
        setSidebarOpen(false);
      },
      true
    );
  }

  function formatPhotonLabel(props) {
    const title =
      props.name ||
      props.street ||
      props.city ||
      props.town ||
      props.state ||
      props.country ||
      "Result";
    const parts = [
      props.housenumber && props.street
        ? `${props.housenumber} ${props.street}`
        : props.street,
      props.city || props.town || props.village,
      props.state,
      props.country,
    ].filter(Boolean);
    const subtitle = parts
      .filter((p) => p.toLowerCase() !== String(title).toLowerCase())
      .join(", ");
    return { title, subtitle };
  }

  function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function guidePinLabels(place) {
    const heading = (place.n || "").trim() || "Untitled";
    const venue = (venueSubtitle(place) || "").trim();
    const layer = layerMeta(place.layer)?.label || place.layer || "";
    const title = venue || heading;
    const subtitle = venue
      ? `${heading}${layer ? ` · ${layer}` : ""}`
      : layer || "";
    return { title, subtitle, heading, venue };
  }

  function searchGuidePins(query, { limit = 8, nearView = true } = {}) {
    const q = query.trim().toLowerCase();
    if (q.length < 2 || !state.places?.length) return [];

    const center = state.map?.getCenter?.();
    const bounds = state.map?.getBounds?.();
    const scored = [];

    for (const place of state.places) {
      if (!Number.isFinite(place.lat) || !Number.isFinite(place.lng)) continue;
      const name = (place.n || "").toLowerCase();
      const notes = (place.d || "").toLowerCase();
      const venue = (venueSubtitle(place) || "").toLowerCase();
      const layer = String(place.layer || "").toLowerCase();
      if (
        !name.includes(q) &&
        !venue.includes(q) &&
        !notes.includes(q) &&
        !layer.includes(q)
      ) {
        continue;
      }

      let score = 0;
      if (name === q || venue === q) score += 120;
      else if (name.startsWith(q) || venue.startsWith(q)) score += 90;
      else if (name.includes(q)) score += 70;
      else if (venue.includes(q)) score += 60;
      else if (notes.includes(q)) score += 35;
      else if (layer.includes(q)) score += 20;

      let dist = Infinity;
      if (nearView && center) {
        dist = haversineKm(center.lat, center.lng, place.lat, place.lng);
        if (bounds?.contains([place.lat, place.lng])) score += 45;
        score += 40 / (1 + dist / 35);
      }

      scored.push({ place, score, dist });
    }

    scored.sort(
      (a, b) => b.score - a.score || (a.dist || 0) - (b.dist || 0)
    );
    return scored.slice(0, limit).map((s) => s.place);
  }

  async function focusGuidePin(place, { fromInput = null } = {}) {
    if (!state.map || !place) return;
    hidePlaceResults();
    hideGuideSearchResults();
    setSidebarOpen(false);

    // Make sure filters aren't hiding the selected pin
    let filtersChanged = false;
    if (!state.activeIcons.has(place.icon)) {
      state.activeIcons.add(place.icon);
      filtersChanged = true;
    }
    if (!state.activeLayers.has(place.layer)) {
      state.activeLayers.add(place.layer);
      filtersChanged = true;
    }
    const tags = place._tags || [];
    if (tags.some((key) => !state.activeTags.has(key))) {
      for (const key of tags) state.activeTags.add(key);
      filtersChanged = true;
    }
    if (filtersChanged && state.data) {
      renderFilterList(els.iconFilters, state.data.icons, "icon");
      renderFilterList(els.layerFilters, state.data.layers, "layer");
      renderFilterList(
        els.tagFilters,
        collectionItems(state.places),
        "tag"
      );
    }

    const labels = guidePinLabels(place);
    if (fromInput) fromInput.value = labels.title;

    const targetZoom = Math.max(state.map.getZoom(), 15);
    state.mapMoving = false;
    state.map.setView([place.lat, place.lng], targetZoom, { animate: false });
    await renderVisibleMarkers();

    let marker = state.markersByKey.get(placeKey(place));
    if (!marker && state.layer) {
      const icon = await getLeafletIcon(place.icon);
      marker = L.marker([place.lat, place.lng], {
        icon,
        keyboard: false,
        riseOnHover: true,
        zIndexOffset: 1500,
      });
      bindPlacePopup(marker, place);
      state.layer.addLayer(marker);
      state.markersByKey.set(placeKey(place), marker);
    }
    marker?.openPopup();
    if (els.placeSearchClear) {
      els.placeSearchClear.hidden = !(els.placeSearch?.value || state.searchMarker);
    }
  }

  async function searchWorldPlaces(query) {
    const q = query.trim();
    if (q.length < 2) return [];

    try {
      const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=6&lang=en`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        const mapped = (data.features || [])
          .map((f) => {
            const coords = f.geometry?.coordinates;
            if (!coords || coords.length < 2) return null;
            const [lng, lat] = coords;
            const { title, subtitle } = formatPhotonLabel(f.properties || {});
            return { lat, lng, title, subtitle };
          })
          .filter(Boolean);
        if (mapped.length) return mapped;
      }
    } catch {
      // fall through to Nominatim
    }

    try {
      const url =
        `https://nominatim.openstreetmap.org/search` +
        `?format=jsonv2&q=${encodeURIComponent(q)}&limit=6&addressdetails=1`;
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      if (!res.ok) return [];
      const data = await res.json();
      return (data || []).map((r) => {
        const title = r.name || String(r.display_name || "").split(",")[0] || "Result";
        return {
          lat: Number(r.lat),
          lng: Number(r.lon),
          title,
          subtitle: r.display_name || "",
        };
      });
    } catch {
      return [];
    }
  }

  function hidePlaceResults() {
    if (!els.placeSearchResults) return;
    els.placeSearchResults.hidden = true;
    els.placeSearchResults.innerHTML = "";
  }

  function hideGuideSearchResults() {
    if (!els.guideSearchResults) return;
    els.guideSearchResults.hidden = true;
    els.guideSearchResults.innerHTML = "";
  }

  function clearPlaceSearchMarker() {
    if (state.searchMarker && state.map) {
      state.map.removeLayer(state.searchMarker);
    }
    state.searchMarker = null;
  }

  function clearPlaceSearch() {
    clearPlaceSearchMarker();
    hidePlaceResults();
    if (els.placeSearch) els.placeSearch.value = "";
    if (els.placeSearchClear) els.placeSearchClear.hidden = true;
  }

  function showPlaceOnMap(place) {
    if (!state.map) return;
    clearPlaceSearchMarker();
    hidePlaceResults();

    const icon = L.divIcon({
      className: "rg-search-marker",
      html: `<span class="rg-search-pin" aria-hidden="true"></span>`,
      iconSize: [22, 22],
      iconAnchor: [11, 22],
      popupAnchor: [0, -18],
    });

    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      `${place.title} ${place.subtitle || ""} ${place.lat},${place.lng}`
    )}`;

    state.searchMarker = L.marker([place.lat, place.lng], {
      icon,
      zIndexOffset: 2000,
      keyboard: false,
    })
      .addTo(state.map)
      .bindPopup(
        `<div class="rg-search-popup">
          <h3 class="title">${escapeHtml(place.title)}</h3>
          ${
            place.subtitle
              ? `<p class="sub">${escapeHtml(place.subtitle)}</p>`
              : ""
          }
          <p class="hint">Search result — not in Randy's Guide</p>
          <p class="maps-link"><a href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a></p>
        </div>`,
        { maxWidth: 280 }
      )
      .openPopup();

    const targetZoom = Math.max(state.map.getZoom(), 14);
    state.map.flyTo([place.lat, place.lng], targetZoom, { duration: 0.75 });
    if (els.placeSearchClear) els.placeSearchClear.hidden = false;
  }

  function appendResultGroup(list, label) {
    const li = document.createElement("li");
    li.className = "result-group";
    li.textContent = label;
    list.appendChild(li);
  }

  function appendGuidePinResult(list, place, { onPick, showIcon = false } = {}) {
    const labels = guidePinLabels(place);
    const meta = iconMeta(place.icon);
    const li = document.createElement("li");
    li.setAttribute("role", "option");
    const btn = document.createElement("button");
    btn.type = "button";
    if (showIcon) btn.className = "result-with-icon";

    let iconHtml = "";
    if (showIcon) {
      const color = ICON_COLORS[place.icon] || "#607D8B";
      const tintClass = meta?.tint ? " tint" : "";
      if (meta?.iconUrl) {
        iconHtml = `<span class="result-pin${tintClass}" style="--pin-bg:${color}" aria-hidden="true"><img src="${escapeHtml(url(meta.iconUrl))}" alt="" width="22" height="22" /></span>`;
      } else {
        iconHtml = `<span class="result-pin-dot" style="background:${color}" aria-hidden="true"></span>`;
      }
    }

    btn.innerHTML = `${iconHtml}<span class="result-copy"><span class="result-title">${escapeHtml(labels.title)}</span>
      <span class="result-sub">${escapeHtml(
        labels.subtitle || "Guide pin"
      )}</span></span>`;
    btn.addEventListener("click", () => onPick(place));
    li.appendChild(btn);
    list.appendChild(li);
  }

  function renderGuideSearchResults(pins, { status = "" } = {}) {
    const list = els.guideSearchResults;
    if (!list) return;
    list.innerHTML = "";

    if (status) {
      const li = document.createElement("li");
      li.className = "result-status";
      li.textContent = status;
      list.appendChild(li);
      list.hidden = false;
      return;
    }

    if (!pins.length) {
      const li = document.createElement("li");
      li.className = "result-empty";
      li.textContent = "No matching pins";
      list.appendChild(li);
      list.hidden = false;
      return;
    }

    for (const place of pins) {
      appendGuidePinResult(list, place, {
        onPick: (p) => {
          focusGuidePin(p, { fromInput: els.search });
        },
      });
    }
    list.hidden = false;
  }

  function renderPlaceResults({ pins = [], world = [], status = "" } = {}) {
    const list = els.placeSearchResults;
    if (!list) return;
    list.innerHTML = "";

    if (status && !pins.length && !world.length) {
      const li = document.createElement("li");
      li.className = "result-status";
      li.textContent = status;
      list.appendChild(li);
      list.hidden = false;
      return;
    }

    if (!pins.length && !world.length) {
      const li = document.createElement("li");
      li.className = "result-empty";
      li.textContent = "No places found";
      list.appendChild(li);
      list.hidden = false;
      return;
    }

    if (pins.length) {
      appendResultGroup(list, "Your pins");
      for (const place of pins) {
        appendGuidePinResult(list, place, {
          showIcon: true,
          onPick: (p) => {
            clearPlaceSearchMarker();
            focusGuidePin(p, { fromInput: els.placeSearch });
            if (els.placeSearchClear) els.placeSearchClear.hidden = false;
          },
        });
      }
    }

    if (world.length) {
      appendResultGroup(list, "Other places");
      for (const place of world) {
        const li = document.createElement("li");
        li.setAttribute("role", "option");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.innerHTML = `<span class="result-title">${escapeHtml(place.title)}</span>${
          place.subtitle
            ? `<span class="result-sub">${escapeHtml(place.subtitle)}</span>`
            : ""
        }`;
        btn.addEventListener("click", () => {
          if (els.placeSearch) els.placeSearch.value = place.title;
          showPlaceOnMap(place);
        });
        li.appendChild(btn);
        list.appendChild(li);
      }
    }

    list.hidden = false;
  }

  function wireGuideSearch() {
    if (!els.search || !els.guideSearchResults) return;

    let timer = null;

    const runSearch = () => {
      const q = els.search.value.trim();
      state.query = els.search.value;
      scheduleRender();
      if (q.length < 2) {
        hideGuideSearchResults();
        return;
      }
      const pins = searchGuidePins(q, { limit: 8, nearView: true });
      renderGuideSearchResults(pins);
    };

    els.search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(runSearch, 120);
    });

    els.search.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        hideGuideSearchResults();
        els.search.blur();
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const first = els.guideSearchResults?.querySelector("button");
        if (first) first.click();
      }
    });

    els.search.addEventListener("focus", () => {
      if (els.guideSearchResults?.children.length) {
        els.guideSearchResults.hidden = false;
      }
    });

    document.addEventListener("click", (e) => {
      const wrap = els.search?.closest(".search-wrap");
      if (wrap && !wrap.contains(e.target)) hideGuideSearchResults();
    });
  }

  function wirePlaceSearch() {
    if (!els.placeSearch || !els.placeSearchResults) return;

    let timer = null;
    let seq = 0;

    const runSearch = async () => {
      const q = els.placeSearch.value.trim();
      if (els.placeSearchClear) els.placeSearchClear.hidden = !q && !state.searchMarker;
      if (q.length < 2) {
        hidePlaceResults();
        return;
      }
      const mySeq = ++seq;
      const pins = searchGuidePins(q, { limit: 3, nearView: true });
      renderPlaceResults({
        pins,
        world: [],
        status: pins.length ? "" : "Searching…",
      });
      const world = await searchWorldPlaces(q);
      if (mySeq !== seq) return;
      renderPlaceResults({ pins, world });
    };

    els.placeSearch.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(runSearch, 200);
    });

    els.placeSearch.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        hidePlaceResults();
        els.placeSearch.blur();
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const first = els.placeSearchResults?.querySelector("button");
        if (first) first.click();
        else runSearch();
      }
    });

    els.placeSearch.addEventListener("focus", () => {
      if (els.placeSearchResults && els.placeSearchResults.children.length) {
        els.placeSearchResults.hidden = false;
      }
    });

    document.addEventListener("click", (e) => {
      const wrap = document.querySelector(".map-chrome");
      if (wrap && !wrap.contains(e.target)) hidePlaceResults();
    });

    els.placeSearchClear?.addEventListener("click", () => {
      clearPlaceSearch();
      els.placeSearch.focus();
    });
  }

  function setBaseLayer(key) {
    if (!state.map || !state.baseLayers) return;
    if (key !== "road" && key !== "satellite") return;
    if (state.activeBase === key) return;

    const prev = state.baseLayers[state.activeBase];
    const next = state.baseLayers[key];
    if (prev) state.map.removeLayer(prev);
    if (next) state.map.addLayer(next);
    state.activeBase = key;

    document.querySelectorAll("[data-basemap]").forEach((btn) => {
      btn.setAttribute(
        "aria-pressed",
        String(btn.getAttribute("data-basemap") === key)
      );
    });
  }

  function wireBasemapToggle() {
    document.querySelectorAll("[data-basemap]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setBaseLayer(btn.getAttribute("data-basemap"));
      });
    });
  }

  function initMap() {
    state.map = L.map("map", {
      zoomControl: false,
      worldCopyJump: true,
    }).setView([20, 0], 2);

    L.control.zoom({ position: "bottomright" }).addTo(state.map);

    const roadLayer = L.tileLayer(
      "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
      {
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
        subdomains: "abcd",
        maxZoom: 20,
      }
    );

    // Hybrid satellite: imagery + roads/borders/city labels (closer to Google Satellite)
    const satelliteImagery = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      {
        attribution:
          "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community",
        maxZoom: 19,
      }
    );
    const satelliteRoads = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}",
      {
        opacity: 0.9,
        maxZoom: 19,
        pane: "overlayPane",
      }
    );
    const satelliteLabels = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
      {
        opacity: 0.95,
        maxZoom: 19,
        pane: "overlayPane",
      }
    );
    const satelliteLayer = L.layerGroup([
      satelliteImagery,
      satelliteRoads,
      satelliteLabels,
    ]);

    satelliteLayer.addTo(state.map);
    state.baseLayers = { road: roadLayer, satellite: satelliteLayer };
    state.activeBase = "satellite";
    wireBasemapToggle();

    state.canvasRenderer = L.canvas({ padding: 0.5 });
    state.layer = L.layerGroup().addTo(state.map);

    // Don't cancel in-flight pin loads on pan/zoom — that left holes when zoomed out.
    // Just defer starting a *new* pass until the gesture ends.
    const beginMapGesture = () => {
      state.mapMoving = true;
      clearTimeout(state.renderTimer);
      state.renderPending = true;
    };
    const endMapGesture = () => {
      state.mapMoving = false;
      scheduleRender({ immediate: true });
    };
    state.map.on("movestart", beginMapGesture);
    state.map.on("zoomstart", beginMapGesture);
    state.map.on("moveend", endMapGesture);
    state.map.on("zoomend", endMapGesture);

    wireLocationTracking();
  }

  async function boot() {
    initMap();
    wireActions();
    setupPwa();

    try {
      await loadPlaces();
      const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
      idle(() => maybeAutoStartLocation());
      const hasApi = await detectSyncApi();
      if (hasApi) {
        try {
          const meta = await fetchMeta();
          state.contentHash = meta.contentHash || null;
          updateSyncStatus(meta);
        } catch {
          updateSyncStatus(null);
        }
        startPolling();
      }
    } catch (err) {
      console.error(err);
      els.status.textContent =
        "Could not load map data. If you're online, try refreshing.";
      els.syncStatus.textContent = "Data not reachable";
      setLoading(false);
    }
  }

  function isStandalone() {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true
    );
  }

  function isIos() {
    return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
  }

  function setupPwa() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register(url("sw.js"), { scope: BASE }).catch((err) => {
        console.warn("Service worker registration failed", err);
      });
    }

    const banner = document.getElementById("install-banner");
    const installBtn = document.getElementById("install-btn");
    const dismissBtn = document.getElementById("install-dismiss");
    const instructions = document.getElementById("install-instructions");
    if (!banner || !installBtn || !dismissBtn || !instructions) return;

    if (isStandalone() || localStorage.getItem("rg-install-dismissed") === "1") {
      return;
    }

    let deferredPrompt = null;

    const showBanner = () => {
      banner.hidden = false;
    };

    dismissBtn.addEventListener("click", () => {
      localStorage.setItem("rg-install-dismissed", "1");
      banner.hidden = true;
    });

    window.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      deferredPrompt = event;
      instructions.textContent =
        "Install for a full-screen app icon on your home screen.";
      installBtn.hidden = false;
      showBanner();
    });

    installBtn.addEventListener("click", async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
      banner.hidden = true;
    });

    // iOS has no beforeinstallprompt — show Share instructions instead
    if (isIos()) {
      instructions.textContent =
        "In Safari: tap Share, then “Add to Home Screen”.";
      installBtn.hidden = true;
      showBanner();
    }
  }

  boot();
})();
