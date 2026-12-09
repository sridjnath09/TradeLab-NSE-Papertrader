/** Colours come from CSS variables (src/index.css) so light and dark themes share one set of class names. */
const v = (n) => `rgb(var(--${n}) / <alpha-value>)`;
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: ["class"],
  theme: {
    extend: {
      colors: {
        bg: v("bg"), surface: v("surface"), raised: v("raised"), line: v("line"),
        ink: v("ink"), muted: v("muted"), faint: v("faint"),
        up: v("up"), down: v("down"), buy: v("buy"), sell: v("sell"), accent: v("accent"), warn: v("warn"),
      },
      fontFamily: { sans: ["Inter", "system-ui", "sans-serif"], mono: ["'JetBrains Mono'", "ui-monospace", "monospace"] },
      boxShadow: { pop: "0 12px 40px -12px rgb(0 0 0 / .45)" },
      keyframes: {
        flashUp: { "0%": { backgroundColor: "rgb(var(--up) / .28)" }, "100%": { backgroundColor: "transparent" } },
        flashDown: { "0%": { backgroundColor: "rgb(var(--down) / .28)" }, "100%": { backgroundColor: "transparent" } },
        slideIn: { "0%": { transform: "translateX(24px)", opacity: 0 }, "100%": { transform: "none", opacity: 1 } },
        rise: { "0%": { transform: "translateY(16px)", opacity: 0 }, "100%": { transform: "none", opacity: 1 } },
      },
      animation: {
        flashUp: "flashUp .9s ease-out", flashDown: "flashDown .9s ease-out",
        slideIn: "slideIn .22s ease-out", rise: "rise .22s ease-out",
      },
    },
  },
};
