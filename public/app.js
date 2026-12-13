"use strict";
(function () {
  var PAGE = 30;
  var $ = function (id) { return document.getElementById(id); };
  var feedList = $("feedList"), feedEmpty = $("feedEmpty"), moreBtn = $("moreBtn");
  var liveState = $("liveState"), searchResult = $("searchResult");
  var currentNick = "", lastId = null, token = 0;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function fmtDate(iso) {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? "—" : d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
  }
  function fmtOffset(sec) {
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + "h" : "") + m + "m" + s + "s";
  }
  function api(path, opts) {
    var slow = setTimeout(function () {
      liveState.textContent = "ACORDANDO O SERVIDOR… PODE LEVAR ATÉ 1 MINUTO";
      liveState.style.color = "#d99b47";
    }, 4000);
    opts = opts || {};
    if (opts.method === "POST") { opts.headers = { "Content-Type": "application/json" }; opts.body = "{}"; }
    return fetch(path, opts).then(function (r) {
      return r.json().then(function (body) {
        if (!r.ok) throw new Error(body && body.error ? body.error : "Erro " + r.status);
        return body;
      });
    }).finally(function () { clearTimeout(slow); });
  }
  function setLive(ok) {
    liveState.style.color = ok ? "" : "#d99b47";
    liveState.textContent = ok ? "AO VIVO" : "SERVIDOR INDISPONÍVEL";
  }

  function card(m) {
    var a = el("article", "event");
    a.appendChild(el("div", "thumb", "✕"));
    var mid = document.createElement("div");
    var h = el("h3");
    h.appendChild(el("span", null, m.streamer.name));
    h.appendChild(document.createTextNode(" " + m.label));
    mid.appendChild(h);
    mid.appendChild(el("p", null, "Canal: " + m.streamer.login + " • Twitch • aos " + fmtOffset(m.offsetSeconds) + " da live"));
    mid.appendChild(el("time", null, fmtDate(m.occurredAt)));
    a.appendChild(mid);
    if (typeof m.clipUrl === "string" && /^https:\/\//.test(m.clipUrl)) {
      var l = el("a", "watch", "VER MOMENTO ↗");
      l.href = m.clipUrl; l.target = "_blank"; l.rel = "noopener noreferrer";
      a.appendChild(l);
    } else {
      a.appendChild(el("span", "watch", "VÍDEO PROCESSANDO"));
    }
    return a;
  }
  function showEmpty(msg) { feedEmpty.textContent = msg; feedEmpty.hidden = false; }

  function loadStats() {
    api("/api/stats").then(function (s) {
      $("stEvents").textContent = s.moments;
      $("stPlayers").textContent = s.streamers;
      $("stPlatforms").textContent = s.platforms;
    }).catch(function () {});
  }

  function loadFeed(append) {
    var t = ++token;
    moreBtn.hidden = true;
    api("/api/moments?limit=" + PAGE + (append && lastId ? "&before=" + lastId : "")).then(function (res) {
      if (t !== token) return;
      setLive(true);
      if (!append) feedList.textContent = "";
      res.moments.forEach(function (m) { feedList.appendChild(card(m)); });
      if (res.moments.length) lastId = res.moments[res.moments.length - 1].id;
      if (!feedList.children.length) showEmpty("Ainda não há momentos registrados."); else feedEmpty.hidden = true;
      moreBtn.hidden = res.moments.length < PAGE;
    }).catch(function (err) {
      if (t !== token) return;
      setLive(false);
      if (!append) { feedList.textContent = ""; showEmpty("Não foi possível carregar os momentos. " + err.message); }
    });
  }

  function search(nick) {
    var t = ++token;
    moreBtn.hidden = true;
    searchResult.textContent = "Pesquisando…";
    api("/api/search?nick=" + encodeURIComponent(nick) + "&limit=100").then(function (res) {
      if (t !== token) return;
      setLive(true);
      feedList.textContent = "";
      res.moments.forEach(function (m) { feedList.appendChild(card(m)); });
      searchResult.textContent = res.count + " momento(s) para \"" + res.nick + "\"";
      if (!res.count) showEmpty("Nenhum momento encontrado para esse streamer."); else feedEmpty.hidden = true;
      $("feedTitle").textContent = "RESULTADOS DA PESQUISA";
      $("feed").scrollIntoView({ behavior: "smooth", block: "start" });
    }).catch(function (err) {
      if (t !== token) return;
      searchResult.textContent = err.message;
    });
  }

  function backToFeed() {
    currentNick = ""; lastId = null; searchResult.textContent = "";
    $("feedTitle").textContent = "ÚLTIMOS MOMENTOS";
    loadFeed(false);
  }

  $("searchForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var nick = $("q").value.trim();
    if (!nick) { backToFeed(); return; }
    currentNick = nick; search(nick);
  });
  $("q").addEventListener("input", function () { if (!this.value && currentNick) backToFeed(); });
  moreBtn.addEventListener("click", function () { loadFeed(true); });

  // ---------- Painel do streamer ----------
  function renderMine(list) {
    var box = $("myList");
    box.textContent = "";
    list.forEach(function (m) { box.appendChild(card(m)); });
    if (!list.length) box.appendChild(el("p", "hint", "Nenhum momento seu ainda."));
  }

  function loadMe() {
    api("/api/me").then(function (me) {
      if (!me.twitchEnabled) {
        $("loginBtn").removeAttribute("href");
        $("loginBtn").textContent = "LOGIN INDISPONÍVEL";
        return;
      }
      if (!me.loggedIn) return;
      $("loginBtn").textContent = "MEU PAINEL";
      $("loginBtn").setAttribute("href", "#painel");
      $("painel").hidden = false;
      $("pTitle").textContent = "PAINEL DE " + me.streamer.name.toUpperCase();
      if (me.streamer.hasKey) $("keyMsg").textContent = "Você já tem uma chave. Gerar outra invalida a anterior.";
      renderMine(me.moments);
      if (location.hash === "#painel") $("painel").scrollIntoView();
    }).catch(function () {});
  }

  $("keyBtn").addEventListener("click", function () {
    if (!confirm("Gerar uma nova chave invalida a anterior. Continuar?")) return;
    api("/api/me/key", { method: "POST" }).then(function (r) {
      $("keyBox").value = r.key;
      $("copyBtn").hidden = false;
      $("keyMsg").textContent = "Copie agora. Esta chave não será mostrada de novo.";
    }).catch(function (e) { $("keyMsg").textContent = e.message; });
  });
  $("copyBtn").addEventListener("click", function () {
    $("keyBox").select();
    if (navigator.clipboard) navigator.clipboard.writeText($("keyBox").value).catch(function () {});
    $("keyMsg").textContent = "Chave copiada.";
  });
  $("testBtn").addEventListener("click", function () {
    $("testMsg").textContent = "Enviando…";
    api("/api/me/test", { method: "POST" }).then(function (r) {
      if (r.saved) {
        $("testMsg").textContent = "Momento salvo!";
        loadMe(); loadStats(); loadFeed(false);
      } else if (r.reason === "offline") {
        $("testMsg").textContent = "Você precisa estar ao vivo na Twitch para registrar um momento.";
      } else {
        $("testMsg").textContent = "Já existe um momento igual agora há pouco. Aguarde alguns segundos.";
      }
    }).catch(function (e) { $("testMsg").textContent = e.message; });
  });
  $("logoutBtn").addEventListener("click", function () {
    api("/api/me/logout", { method: "POST" }).then(function () { location.href = "/"; });
  });

  if (/[?&]erro=login/.test(location.search)) searchResult.textContent = "Não foi possível entrar com a Twitch. Tente de novo.";

  loadStats();
  loadFeed(false);
  loadMe();
})();
