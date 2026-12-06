// bb-plugin-date-line frontend: one small line above the chat box with
// today's date and the days left in this month.
import { useEffect, useState } from "react";
import { definePluginApp } from "@get-bb/plugin-sdk/app";

function describe(now: Date): string {
  const date = now.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const left = lastDay - now.getDate();
  const month = now.toLocaleDateString(undefined, { month: "long" });
  const tail =
    left === 0
      ? `last day of ${month}`
      : `${left} day${left === 1 ? "" : "s"} left in ${month}`;
  return `${date} · ${tail}`;
}

/** Re-renders just after each local midnight so the line never goes stale. */
function useToday(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(() => { setNow(new Date()); }, next.getTime() - now.getTime() + 1000);
    return () => { clearTimeout(timer); };
  }, [now]);
  return now;
}

function DateLine() {
  const now = useToday();
  return (
    <div className="px-1 text-xs text-muted-foreground" aria-label="Today's date">
      {describe(now)}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "date-line",
    scopes: ["thread", "new-thread"],
    banners: [{ id: "date-line", chrome: "bare", component: DateLine }],
  });
});
