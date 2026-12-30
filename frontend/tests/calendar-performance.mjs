import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { preview } from "vite";

test("calendar resize performance", { timeout: 120000 }, async () => {
  const port = 22274;
  const clients = new Set();
  const events = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    response.write(": connected\n\n");
    clients.add(response);
    response.on("close", () => clients.delete(response));
  });
  events.listen(0, "127.0.0.1");
  await once(events, "listening");
  const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true,
    proxy: { "/api/panel/events": `http://127.0.0.1:${events.address().port}` } }, logLevel: "error" });
  const publish = () => {
    for (const client of clients) client.write('event: update\ndata: {"schedule_changed":true}\n\n');
  };
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  let slot;
  let credits = 0;
  let rejectLoad = true;
  let releaseParticipantLoad;
  const participantLoad = new Promise(resolve => { releaseParticipantLoad = resolve; });
  const actions = [];
  const timezonePreferences = new Map();
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(12, 0, 0, 0);
  const localStart = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  async function calendar(role, viewport = { width: 1280, height: 900 }, saved = null) {
    const page = await browser.newPage({ viewport });
    await page.addInitScript(saved => {
      localStorage.setItem("uknowapp-auth", "1");
      if (saved) localStorage.setItem("uknowapp-view-sync-v1:values:admin:12", JSON.stringify(saved));
    }, saved);
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/panel/events") return route.fallback();
      if (url.pathname === "/api/panel/me") {
        return route.fulfill({ json: { id: role === "teacher" ? 11 : 12, role, full_name: "Пользователь",
          permissions: ["dialogs.own", "boards.view", "structure.view",
            ...(role === "admin" ? ["school.manage", "users.manage"] : [])] } });
      }
      if (url.pathname === "/api/push/preferences") {
        return route.fulfill({ json: { categories: {
          chat: { enabled: true }, booking: { enabled: false, participant_ids: null },
          change: { enabled: false, participant_ids: null },
        }, participants: [] } });
      }
      if (url.pathname === "/api/view-preferences") {
        const key = "value:settings.timezone";
        const value = route.request().method() === "PATCH" ? route.request().postDataJSON().values[key] : undefined;
        if (value !== undefined) timezonePreferences.set(role, value);
        return route.fulfill({ json: { values: timezonePreferences.has(role) ? { [key]: timezonePreferences.get(role) } : {} } });
      }
      if (url.pathname === "/api/admin/users") {
        return route.fulfill({ json: [
          { id: 12, role: "student", full_name: "Тестовый ученик" },
          { id: 13, role: "student", full_name: "Другой ученик" },
          { id: 15, role: "student", full_name: "Ученик без уроков" },
          { id: 11, role: "teacher", full_name: "Тестовый учитель" },
        ] });
      }
      if (url.pathname === "/api/admin/overview") return route.fulfill({ json: { teachers: [], counts: {} } });
      if (url.pathname === "/api/schedule/students/12/grants") {
        actions.push("grant");
        assert.equal(route.request().postDataJSON().expected_purchased, credits);
        credits += route.request().postDataJSON().quantity;
        publish();
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === "/api/schedule/students/12/corrections") {
        const { expected_purchased, quantity } = route.request().postDataJSON();
        assert.equal(expected_purchased, credits);
        assert.equal(quantity, -1);
        credits += quantity;
        publish();
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === "/api/schedule/settings") {
        assert.equal(role, "admin");
        return route.fulfill({ json: { change_notice_hours: 5 } });
      }
      if (url.pathname === "/api/schedule") {
        if (role === "admin" && rejectLoad) {
          return route.fulfill({ status: 503, json: { detail: "Расписание временно недоступно" } });
        }
        if (role === "admin" && url.searchParams.get("participant_id") === "13") {
          await participantLoad;
          return route.fulfill({ json: {
            slots: url.searchParams.get("include_slots") === "false" ? [] : [{
              id: "other-student-slot", teacher_id: 11, status: "booked", revision: 1, can_change: true, student_name: "Александрова Александра",
              starts_at: new Date(tomorrow.getTime() + 7200000).toISOString(),
              ends_at: new Date(tomorrow.getTime() + 10200000).toISOString(),
            }, {
              id: "early-student-slot", teacher_id: 11, status: "booked", revision: 1, can_change: true,
              starts_at: new Date(tomorrow.getTime() - 7 * 3600000).toISOString(),
              ends_at: new Date(tomorrow.getTime() - 7 * 3600000 + 3000000).toISOString(),
            }],
            counters: { purchased: 5, active: 2, available: 3, past: 0 },
          } });
        }
        if (role === "admin" && url.searchParams.get("participant_id") === "15") {
          return route.fulfill({ json: { slots: [], counters: { purchased: 0, active: 0, available: 0, past: 0 } } });
        }
        const booked = slot?.status === "booked";
        return route.fulfill({ json: { change_notice_hours: 5, slots: Array.from({length: 70}, (_, i) => ({ id: `profile-${i}`, teacher_id: 11, status: "booked", revision: 1, can_change: true, student_name: "Тестовый ученик", starts_at: new Date(+tomorrow + Math.floor(i / 5) * 86400000 + (i % 5) * 3600000).toISOString(), ends_at: new Date(+tomorrow + Math.floor(i / 5) * 86400000 + (i % 5) * 3600000 + 3000000).toISOString() })), queue: [],
          counter_details: role === "teacher" ? { queue: [{ id: 12, name: "Тестовый ученик", count: 1 }] } : {},
          counters: { purchased: credits, active: Number(booked), available: credits - Number(booked), past: 0 } } });
      }
      if (url.pathname.startsWith("/api/schedule/slots")) {
        const body = route.request().postDataJSON();
        if (route.request().method() === "POST") {
          if (role === "admin") assert.equal(body.teacher_id, 11);
          actions.push("open");
          slot = { ...body, teacher_id: 11, status: "open", revision: 1, can_change: true };
        } else {
          assert.equal(body.revision, slot.revision);
          if (role === "teacher" && body.action === "book") assert.equal(body.student_id, 12);
          actions.push(body.action);
          if (body.action === "move") {
            assert.ok(["teacher", "admin"].includes(role), "Only staff can move a booking");
            assert.equal(slot.status, actions.includes("cancel_and_close") ? "open" : "booked");
            assert.equal(Date.parse(body.starts_at), tomorrow.getTime() + (role === "admin" && slot.status === "booked" ? 2 : 1) * 3600000);
            slot = { ...slot, starts_at: body.starts_at, ends_at: new Date(Date.parse(body.starts_at) + 3000000).toISOString(),
              revision: slot.revision + 1 };
          } else {
            slot = { ...slot, status: body.action === "book" ? "booked" : ["close", "cancel_and_close"].includes(body.action) ? "closed" : "open", revision: slot.revision + 1 };
          }
        }
        publish();
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({ json: [] });
    });
    const eventConnection = role === "student"
      ? page.waitForResponse(response => response.url().endsWith("/api/panel/events") && response.ok()) : null;
    await page.goto(`http://127.0.0.1:${port}/schedule`);
    await eventConnection;
    return page;
  }


  try {
    await mkdir("performance-report", { recursive: true });
    const page = await calendar("teacher");
    await page.locator(".schedule-calendar-scroll").waitFor({state:"visible"});
    await page.locator(".schedule-free-time-block").first().waitFor({state:"attached"});
    await page.evaluate(() => document.fonts.ready);
    const cdp = await page.context().newCDPSession(page);
    const cpuRate = Number(process.env.CALENDAR_CPU_RATE || 1);
    await cdp.send("Emulation.setCPUThrottlingRate", {rate:cpuRate});
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.start");
    await cdp.send("Performance.enable");
    const before = await cdp.send("Performance.getMetrics");
    await cdp.send("Tracing.start", {categories:"devtools.timeline,blink.user_timing,toplevel,disabled-by-default-devtools.timeline.frame",transferMode:"ReturnAsStream"});
    await page.evaluate(() => {
      window.resizeFrames = [];
      let last = performance.now();
      function tick(now) { window.resizeFrames.push(now-last); last=now; window.resizeRAF=requestAnimationFrame(tick); }
      window.resizeRAF=requestAnimationFrame(tick);
    });
    const samples = [];
    for (const width of [...Array.from({length:46},(_,i)=>1280-i*20), ...Array.from({length:46},(_,i)=>380+i*20)]) {
      await page.setViewportSize({width,height:900});
      samples.push(await page.evaluate(() => {
        const grid=document.querySelector(".schedule-participant-counters");
        const region=document.querySelector(".schedule-calendar-scroll");
        return {width:innerWidth, columns:grid?getComputedStyle(grid).gridTemplateColumns:null, scrollLeft:region.scrollLeft, scrollWidth:region.scrollWidth, clientWidth:region.clientWidth};
      }));
      await page.waitForTimeout(20);
    }
    const frames=await page.evaluate(()=>{cancelAnimationFrame(window.resizeRAF);return window.resizeFrames;});
    const after=await cdp.send("Performance.getMetrics");
    const {profile}=await cdp.send("Profiler.stop");
    await writeFile("performance-report/cpu.cpuprofile",JSON.stringify(profile));
    const hits=new Map();
    for(const id of profile.samples??[]) hits.set(id,(hits.get(id)??0)+1);
    const hotFunctions=profile.nodes.filter(n=>hits.has(n.id)).map(n=>({name:n.callFrame.functionName||"(anonymous)",url:n.callFrame.url,line:n.callFrame.lineNumber+1,samples:hits.get(n.id)})).sort((a,b)=>b.samples-a.samples).slice(0,20);
    const completed=new Promise(resolve=>cdp.once("Tracing.tracingComplete",resolve));
    await cdp.send("Tracing.end");
    const {stream}=await completed;
    let trace="";
    for (;;) {const chunk=await cdp.send("IO.read",{handle:stream});trace+=chunk.base64Encoded?Buffer.from(chunk.data,"base64").toString():chunk.data;if(chunk.eof)break;}
    await cdp.send("IO.close",{handle:stream});
    await writeFile("performance-report/trace.json",trace);
    const events=JSON.parse(trace).traceEvents;
    const timings={};
    for(const e of events) if(e.ph==="X" && ["Layout","UpdateLayoutTree","Paint","FunctionCall","FireAnimationFrame","RunTask"].includes(e.name)){const t=timings[e.name]??={count:0,totalMs:0,maxMs:0};t.count++;t.totalMs+=(e.dur??0)/1000;t.maxMs=Math.max(t.maxMs,(e.dur??0)/1000);}
    const sorted=frames.slice().sort((a,b)=>a-b);
    const metrics=Object.fromEntries(after.metrics.map(m=>[m.name,m.value-(before.metrics.find(x=>x.name===m.name)?.value??0)]));
    const report={cpuRate,hotFunctions,scenario:"teacher, mocked API, 70 lessons, 1280–380–1280 px",frames:{count:frames.length,p95Ms:sorted[Math.floor(sorted.length*.95)],maxMs:Math.max(...frames),over33ms:frames.filter(x=>x>33.3).length},metrics,timings,samples};
    await writeFile("performance-report/report.json",JSON.stringify(report,null,2));
    console.log(JSON.stringify({...report,samples:undefined},null,2));
    await page.close();
  } finally {
    releaseParticipantLoad();
    await browser.close();
    events.closeAllConnections();
    events.close();
    await new Promise((resolve,reject)=>server.httpServer.close(error=>error?reject(error):resolve()));
  }
});
