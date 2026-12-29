window.__ModuleLoader__.load({
  id: "dsh-app-bridge",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect } = React;
    const API = "http://127.0.0.1:7788/api/pair/panel-state";

    function SuConsoleSection() {
      const [st, setSt] = useState(null);
      const [err, setErr] = useState("");
      const [busy, setBusy] = useState(false);

      const load = () => {
        fetch(API, { cache: "no-store" }).then((r) => r.json()).then((x) => {
          setSt(x || null);
          setErr("");
        }).catch(() => {
          setErr("读不到 SU 控制台配对面板，确认 DSH 里的 dsh-app-bridge 插件正在运行。");
        });
      };

      useEffect(() => {
        let alive = true;
        const pull = () => {
          fetch(API, { cache: "no-store" }).then((r) => r.json()).then((x) => {
            if (!alive) return;
            setSt(x || null);
            setErr("");
          }).catch(() => {
            if (alive) setErr("读不到 SU 控制台配对面板，确认 DSH 里的 dsh-app-bridge 插件正在运行。");
          });
        };
        pull();
        const timer = setInterval(pull, 2000);
        return () => { alive = false; clearInterval(timer); };
      }, []);

      const refresh = () => {
        if (busy) return;
        setBusy(true);
        fetch("http://127.0.0.1:7788/api/pair/newcode", { method: "POST", body: "{}" })
          .then(() => { load(); })
          .catch(() => { setErr("刷新配对码失败，确认电脑上的 DSH 还开着。"); })
          .finally(() => { setBusy(false); });
      };

      const card = {
        background: "var(--dsw-alias-bg-layer, rgba(127,127,127,.08))",
        border: "1px solid var(--dsw-alias-border-default, rgba(127,127,127,.22))",
        borderRadius: "18px",
        padding: "18px",
        marginTop: "14px",
      };
      const muted = { color: "var(--dsw-alias-label-secondary, #8b97a9)", fontSize: "13px", lineHeight: 1.8 };

      if (err) {
        return h("div", { style: { padding: "20px", maxWidth: "760px" } },
          h("h2", { style: { margin: "0 0 8px", fontSize: "22px" } }, "SU控制台"),
          h("p", { style: { color: "#ff8b8b", margin: 0 } }, err));
      }
      if (!st) {
        return h("div", { style: { padding: "20px", maxWidth: "760px" } },
          h("h2", { style: { margin: "0 0 8px", fontSize: "22px" } }, "SU控制台"),
          h("p", { style: muted }, "正在读取配对面板…"));
      }
      const left = Math.max(0, Number(st.left || 0));
      const mm = String(Math.floor(left / 60)).padStart(2, "0");
      const ss = String(left % 60).padStart(2, "0");
      const addrs = Array.isArray(st.addrs) ? st.addrs : [];

      return h("div", { style: { padding: "20px", maxWidth: "760px" } },
        h("h2", { style: { margin: "0 0 6px", fontSize: "22px" } }, "SU控制台"),
        h("p", { style: { ...muted, margin: "0 0 4px" } }, "手机 App「溯忘鱼生」第一次打开时，扫这里的二维码，或输入下面的随机 6 位验证码，就能连接这台电脑。"),
        h("div", { style: card },
          h("div", { style: { display: "flex", flexWrap: "wrap", gap: "24px", alignItems: "center" } },
            h("div", {
              style: { width: "248px", height: "248px", boxSizing: "border-box", padding: "10px", background: "#ffffff", borderRadius: "16px", display: "flex", alignItems: "center", justifyContent: "center", flex: "0 0 auto" },
              dangerouslySetInnerHTML: { __html: st.qr || "" },
            }),
            h("div", { style: { flex: "1 1 220px", minWidth: "220px" } },
              h("div", { style: { ...muted, marginBottom: "4px" } }, "6 位随机配对码 · 15 分钟有效，用掉即作废"),
              h("div", { style: { fontSize: "42px", lineHeight: 1.2, fontWeight: 800, letterSpacing: "10px", fontFamily: "ui-monospace, Consolas, monospace", padding: "8px 0" } }, String(st.code || "------")),
              h("div", { style: muted }, "有效 " + mm + ":" + ss + " · 扫码票据 5 分钟有效，扫一次即作废"),
              h("div", { style: { display: "flex", gap: "10px", flexWrap: "wrap", marginTop: "14px" } },
                h("button", { type: "button", onClick: refresh, disabled: busy, style: { border: 0, borderRadius: "12px", padding: "9px 15px", background: "#2f6bff", color: "#fff", fontSize: "13px", cursor: "pointer", opacity: busy ? 0.6 : 1 } }, busy ? "正在刷新…" : "换一个新码 / 刷新二维码")),
              h("div", { style: { marginTop: "14px", fontSize: "13px", color: st.paired ? "#56c596" : "var(--dsw-alias-label-secondary, #8b97a9)" } }, st.paired ? "手机已配对 ✓" : "还没有手机完成配对"),
            ),
          ),
        ),
        h("div", { style: card },
          h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "手机怎么连"),
          h("ol", { style: { ...muted, margin: 0, paddingLeft: "20px" } },
            h("li", null, "打开手机 App「溯忘鱼生」首次启动的配对页。"),
            h("li", null, "优先点「扫码配对」扫上面的二维码，地址会自动带入；如用随机 6 位码，请在手机同时填写这台电脑当前的局域网或公网地址，再点「用验证码连接」。"),
            h("li", null, "配对成功后手机会保存长期令牌，以后打开不用再配对。"),
          ),
          h("div", { style: { ...muted, marginTop: "10px", wordBreak: "break-all" } }, addrs.length > 0 ? "手机可尝试的电脑地址：" + addrs.join("　·　") : "控制台默认隐藏电脑地址；扫码会自动带入地址，手动填 6 位码时请查看本机网络信息。"),
        ),
        h("div", { style: card },
          h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "安全说明"),
          h("div", { style: muted }, "面板状态只允许电脑本机读取；二维码里只有 5 分钟有效的一次性票据，长期访问令牌不会显示在二维码里。验证码或票据兑换成功后立即作废并自动换新。"),
        ),
      );
    }

    // 桌面 DSH 正在看哪个会话：只上报会话 ID 和窗口可见/聚焦状态，不读消息内容。
    // 主 server 用它判断“用户已经在这个 DSH 聊天界面里”，从而不往手机弹该会话通知。
    function DesktopPresence(props) {
      const sessionId = String(props && props.sessionId || "");
      useEffect(() => {
        if (!sessionId) return;
        const endpoint = "http://127.0.0.1:7790/api/desktop-presence";
        let stopped = false;
        const send = (visible) => {
          fetch(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId, visible }),
            keepalive: true,
          }).catch(() => {});
        };
        const beat = () => {
          if (!stopped) send(document.visibilityState === "visible" && document.hasFocus());
        };
        beat();
        const timer = setInterval(beat, 2000);
        const off = () => send(false);
        const on = () => beat();
        document.addEventListener("visibilitychange", beat);
        window.addEventListener("focus", on);
        window.addEventListener("blur", off);
        window.addEventListener("pagehide", off);
        return () => {
          stopped = true;
          clearInterval(timer);
          document.removeEventListener("visibilitychange", beat);
          window.removeEventListener("focus", on);
          window.removeEventListener("blur", off);
          window.removeEventListener("pagehide", off);
          send(false);
        };
      }, [sessionId]);
      return null;
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        const slots = ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : undefined);
        if (!slots || typeof slots.inject !== "function") return;
        slots.inject("settings.section", () => slots.register({
          name: "settings.section",
          id: "su-console",
          order: 36,
          label: () => "SU控制台",
        }, SuConsoleSection));
        slots.inject("conversation.composer.dock", () => slots.register({
          name: "conversation.composer.dock",
          id: "chao-desktop-presence",
          order: 98,
        }, DesktopPresence));
      },
    };
  },
});
