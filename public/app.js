"use strict";
(function () {
  var PLATFORMS = { twitch: "Twitch", kick: "Kick", youtube: "YouTube" };
  var PAGE = 30;

  var $ = function (id) { return document.getElementById(id); };
  var feedList = $("feedList");
  var feedEmpty = $("feedEmpty");
  var moreBtn = $("moreBtn");
  var liveState = $("liveState");
  var searchResult = $("searchResult");

  var currentNick = "";   // vazio = feed geral
  var lastId = null;      // cursor de paginação do feed geral
  var requestToken = 0;   // evita que respostas antigas sobrescrevam as novas

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function fmtDate(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
  }

  function api(path) {
    var slow = setTimeout(function () {
      liveState.textContent = "ACORDANDO O SERVIDOR… PODE LEVAR ATÉ 1 MINUTO";
      liveState.style.color = "#d99b47";
    }, 4000);
    return fetch(path, { headers: { Accept: "application/json" } })
      .then(function (r) {
        return r.json().then(function (body) {
          if (!r.ok) throw new Error(body && body.error ? body.error : "Erro " + r.status);
          return body;
        });
      })
      .finally(function () { clearTimeout(slow); });
  }

  function setLive(ok) {
    liveState.style.color = ok ? "" : "#d99b47";
    liveState.textContent = ok ? "AO VIVO" : "SERVIDOR INDISPONÍVEL";
  }

  function card(e) {
    var a = el("article", "event");
    a.appendChild(el("div", "thumb", "✕"));

    var mid = document.createElement("div");
    var h = el("h3");
    h.appendChild(el("span", null, e.victim));
    h.appendChild(document.createTextNode(" foi eliminado por " + e.killer));
    mid.appendChild(h);
    mid.appendChild(el("p", null, "Canal: " + e.channel + " • " + (PLATFORMS[e.platform] || e.platform)));
    mid.appendChild(el("time", null, fmtDate(e.occurredAt)));
    a.appendChild(mid);

    if (typeof e.clipUrl === "string" && /^https:\/\//.test(e.clipUrl)) {
      var l = el("a", "watch", "VER MOMENTO ↗");
      l.href = e.clipUrl;
      l.target = "_blank";
      l.rel = "noopener noreferrer";
      a.appendChild(l);
    }
    return a;
  }

  function showEmpty(msg) {
    feedEmpty.textContent = msg;
    feedEmpty.hidden = false;
  }

  function loadStats() {
    api("/api/stats").then(function (s) {
      $("stEvents").textContent = s.events;
      $("stPlayers").textContent = s.players;
      $("stPlatforms").textContent = s.platforms;
    }).catch(function () {});
  }

  // Feed geral (paginado)
  function loadFeed(append) {
    var token = ++requestToken;
    var url = "/api/events?limit=" + PAGE + (append && lastId ? "&before=" + lastId : "");
    moreBtn.hidden = true;
    api(url).then(function (res) {
      if (token !== requestToken) return;
      setLive(true);
      if (!append) feedList.textContent = "";
      res.events.forEach(function (e) { feedList.appendChild(card(e)); });
      if (res.events.length) lastId = res.events[res.events.length - 1].id;
      var total = feedList.children.length;
      if (!total) showEmpty("Ainda não há eventos registrados."); else feedEmpty.hidden = true;
      moreBtn.hidden = res.events.length < PAGE;
    }).catch(function (err) {
      if (token !== requestToken) return;
      setLive(false);
      if (!append) { feedList.textContent = ""; showEmpty("Não foi possível carregar os eventos. " + err.message); }
    });
  }

  // Pesquisa por nickname
  function search(nick) {
    var token = ++requestToken;
    moreBtn.hidden = true;
    searchResult.textContent = "Pesquisando…";
    api("/api/search?nick=" + encodeURIComponent(nick) + "&limit=100").then(function (res) {
      if (token !== requestToken) return;
      setLive(true);
      feedList.textContent = "";
      res.events.forEach(function (e) { feedList.appendChild(card(e)); });
      searchResult.textContent = res.count + " evento(s) para \"" + res.nick + "\"";
      if (!res.count) showEmpty("Nenhum evento encontrado para esse nickname."); else feedEmpty.hidden = true;
      $("feedTitle").textContent = "RESULTADOS DA PESQUISA";
      $("feed").scrollIntoView({ behavior: "smooth", block: "start" });
    }).catch(function (err) {
      if (token !== requestToken) return;
      searchResult.textContent = err.message;
    });
  }

  function backToFeed() {
    currentNick = "";
    lastId = null;
    searchResult.textContent = "";
    $("feedTitle").textContent = "ÚLTIMOS MOMENTOS";
    loadFeed(false);
  }

  $("searchForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var nick = $("q").value.trim();
    if (!nick) { backToFeed(); return; }
    currentNick = nick;
    search(nick);
  });

  $("q").addEventListener("input", function () {
    if (!this.value && currentNick) backToFeed();
  });

  moreBtn.addEventListener("click", function () { loadFeed(true); });

  loadStats();
  loadFeed(false);
})();
