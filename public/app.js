"use strict";
(function () {
  var PAGE = 30;
  var $ = function (id) { return document.getElementById(id); };
  var feedList = $("feedList"), feedEmpty = $("feedEmpty"), moreBtn = $("moreBtn");
  var liveState = $("liveState"), searchResult = $("searchResult");
  var currentNick = "", lastAt = null, token = 0;
  var liveSet = {}; // canais ao vivo agora na categoria ROB RUN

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
    if (opts.method === "POST") {
      opts.headers = { "Content-Type": "application/json" };
      opts.body = JSON.stringify(opts.json || {});
    }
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

  // Um item do feed: abate informado por jogador ("kill") ou morte do próprio streamer ("death").
  function card(m) {
    var kill = m.type === "kill";
    var a = el("article", "event");
    a.setAttribute("data-channel", String(m.channel.login).toLowerCase());
    a.appendChild(el("div", "thumb", kill ? "✦" : "✕"));
    var mid = document.createElement("div");
    var h = el("h3");
    h.appendChild(el("span", null, m.subject));
    h.appendChild(document.createTextNode(" " + m.label + (kill ? " " + m.channel.name : "")));
    mid.appendChild(h);
    mid.appendChild(el("p", null, "Canal: " + m.channel.login + " • Twitch • aos " + fmtOffset(m.offsetSeconds) +
      " da live • " + (kill ? "informado pelo jogador" : "confirmado pelo streamer")));
    mid.appendChild(el("time", null, fmtDate(m.occurredAt)));
    a.appendChild(mid);
    markCard(a);
    if (typeof m.clipUrl === "string" && /^https:\/\//.test(m.clipUrl)) {
      var l = el("a", "watch", "VER MOMENTO ↗");
      l.href = m.clipUrl; l.target = "_blank"; l.rel = "noopener noreferrer";
      a.appendChild(l);
    } else {
      a.appendChild(el("span", "watch", "VÍDEO PROCESSANDO"));
    }
    return a;
  }
  function markCard(card) {
    var ch = card.getAttribute("data-channel");
    if (ch && liveSet[ch] && !card.querySelector(".badge")) {
      var p = card.querySelector("p");
      if (p) { p.appendChild(document.createTextNode(" • ")); p.appendChild(el("span", "badge", "AO VIVO AGORA")); }
    }
  }
  function markAll() { [].forEach.call(document.querySelectorAll(".event[data-channel]"), markCard); }

  // ---------- Ao vivo no ROB RUN ----------
  var liveList = $("liveList"), liveEmpty = $("liveEmpty");

  // ---------- Player da Twitch ----------
  var playerChannel = "", playerChosen = false, playerReady = false;
  function setPlayer(login, byUser) {
    login = String(login || "").toLowerCase();
    if (!/^[a-z0-9_]{3,25}$/.test(login)) return;
    if (byUser) playerChosen = true;
    if (login !== playerChannel) {
      playerChannel = login;
      $("twitchPlayer").src = "https://player.twitch.tv/?channel=" + encodeURIComponent(login) +
        "&parent=" + encodeURIComponent(location.hostname) + "&muted=true&autoplay=true";
    }
    [].forEach.call(document.querySelectorAll("#ptabs .btn"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-ch") === login);
    });
    $("pInfo").textContent = "Assistindo " + login + (liveSet[login] ? " • ao vivo no ROB RUN" : "") +
      ". Se aparecer \"offline\", o streamer não está transmitindo agora. O som começa desligado.";
  }
  function initPlayer() {
    if (playerChosen || playerReady) return; // escolhe sozinho só na primeira vez
    // Prefere quem estiver ao vivo no ROB RUN: skipnho, depois tfue; senão skipnho.
    setPlayer(liveSet.skipnho ? "skipnho" : liveSet.tfue ? "tfue" : "skipnho", false);
    playerReady = true;
  }
  [].forEach.call(document.querySelectorAll("#ptabs .btn"), function (b) {
    b.addEventListener("click", function () { setPlayer(b.getAttribute("data-ch"), true); });
  });
  function liveCard(c) {
    var a = el("article", "event");
    a.appendChild(el("div", "thumb", "●"));
    var mid = document.createElement("div");
    var h = el("h3");
    var link = el("a", null, c.name);
    link.href = "https://www.twitch.tv/" + encodeURIComponent(c.login);
    link.target = "_blank"; link.rel = "noopener noreferrer";
    h.appendChild(link);
    mid.appendChild(h);
    mid.appendChild(el("p", null, (c.title || "Sem título") + " • " + c.viewers + " espectadores" + (c.language ? " • " + c.language.toUpperCase() : "")));
    a.appendChild(mid);
    var box = el("div", "btns");
    var w = el("button", "watch", "ASSISTIR AQUI");
    w.type = "button";
    w.addEventListener("click", function () {
      setPlayer(c.login, true);
      $("aovivo").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    var b = el("button", "watch", "MATEI");
    b.type = "button";
    b.addEventListener("click", function () { pickChannel(c.login); });
    box.appendChild(w); box.appendChild(b);
    a.appendChild(box);
    return a;
  }
  function pickChannel(login) {
    $("kChannel").value = login;
    if (!$("kKiller").value.trim() && currentNick) $("kKiller").value = currentNick;
    $("registrar").scrollIntoView({ behavior: "smooth", block: "start" });
    ($("kKiller").value.trim() ? $("kBtn") : $("kKiller")).focus();
    $("kMsg").textContent = "Canal " + login + " preenchido. Confira o horário e clique em REGISTRAR ABATE.";
  }
  function loadLive() {
    api("/api/live").then(function (res) {
      liveList.textContent = "";
      liveSet = {};
      if (!res.available) {
        liveEmpty.hidden = false;
        liveEmpty.textContent = "A lista de streamers ao vivo não está disponível agora.";
        initPlayer();
        return;
      }
      res.channels.forEach(function (c) { liveSet[c.login] = true; liveList.appendChild(liveCard(c)); });
      $("liveSub").textContent = res.count + " streamer(s) ao vivo na categoria " + (res.game || "ROB RUN") + ". Clique em MATEI no que você derrubou.";
      liveEmpty.hidden = res.count > 0;
      if (!res.count) liveEmpty.textContent = "Ninguém está transmitindo o ROB RUN neste momento.";
      markAll();
      initPlayer();
    }).catch(function (e) {
      liveEmpty.hidden = false;
      liveEmpty.textContent = "Não foi possível carregar os streamers ao vivo. " + e.message;
      initPlayer();
    });
  }
  $("liveRefresh").addEventListener("click", loadLive);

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
    api("/api/feed?limit=" + PAGE + (append && lastAt ? "&before=" + encodeURIComponent(lastAt) : "")).then(function (res) {
      if (t !== token) return;
      setLive(true);
      if (!append) feedList.textContent = "";
      res.items.forEach(function (m) { feedList.appendChild(card(m)); });
      if (res.items.length) lastAt = res.items[res.items.length - 1].occurredAt;
      if (!feedList.children.length) showEmpty("Ainda não há momentos registrados. Seja o primeiro!"); else feedEmpty.hidden = true;
      moreBtn.hidden = res.items.length < PAGE;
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
      res.items.forEach(function (m) { feedList.appendChild(card(m)); });
      searchResult.textContent = res.count + " momento(s) para \"" + res.nick + "\"";
      $("searchNote").hidden = false;
      if (!res.count) showEmpty("Nenhum momento encontrado para esse nome."); else feedEmpty.hidden = true;
      $("feedTitle").textContent = "RESULTADOS DA PESQUISA";
      $("feed").scrollIntoView({ behavior: "smooth", block: "start" });
    }).catch(function (err) {
      if (t !== token) return;
      searchResult.textContent = err.message;
    });
  }

  function backToFeed() {
    currentNick = ""; lastAt = null; searchResult.textContent = ""; $("searchNote").hidden = true;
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

  // ---------- Registrar um abate (sem login) ----------
  function syncMode() {
    var m = $("kMode").value;
    $("kAgoBox").hidden = m !== "ago";
    $("kAtBox").hidden = m !== "at";
  }
  $("kMode").addEventListener("change", syncMode);
  try { $("kKiller").value = localStorage.getItem("rr_killer") || ""; } catch (e) {}

  $("killForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var mode = $("kMode").value, when = { mode: mode };
    if (mode === "ago") when.minutes = Number($("kAgo").value);
    if (mode === "at") {
      if (!$("kAt").value) { $("kMsg").textContent = "Escolha a data e a hora."; return; }
      when.at = new Date($("kAt").value).toISOString();
    }
    var killer = $("kKiller").value.trim();
    try { localStorage.setItem("rr_killer", killer); } catch (e) {}
    $("kBtn").disabled = true;
    $("kMsg").textContent = "Procurando a live… (se o servidor estava dormindo, pode levar até 1 minuto)";
    $("kResult").textContent = "";
    api("/api/kills", {
      method: "POST",
      json: { killer: killer, channel: $("kChannel").value, when: when, website: $("kWebsite").value }
    }).then(function (r) {
      if (r.saved) {
        $("kMsg").textContent = "Abate registrado!";
        $("kResult").appendChild(card(r.item));
        loadStats(); backToFeed();
      } else if (r.reason === "duplicate") {
        $("kMsg").textContent = "Esse abate já foi registrado há pouco.";
      } else {
        $("kMsg").textContent = "Não foi possível registrar.";
      }
    }).catch(function (e) {
      $("kMsg").textContent = e.message;
    }).finally(function () { $("kBtn").disabled = false; });
  });

  // ---------- Painel do streamer (opcional) ----------
  function renderMine(list) {
    var box = $("myList");
    box.textContent = "";
    list.forEach(function (m) {
      box.appendChild(card({
        type: "death", subject: m.streamer.name, label: m.label, channel: { login: m.streamer.login, name: m.streamer.name },
        occurredAt: m.occurredAt, offsetSeconds: m.offsetSeconds, clipUrl: m.clipUrl
      }));
    });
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
        loadMe(); loadStats(); backToFeed();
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

  syncMode();
  loadLive();
  setInterval(loadLive, 60000);
  loadStats();
  loadFeed(false);
  loadMe();
})();
