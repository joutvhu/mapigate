import type { RawProviderQuotaResult, RawQuotaBucket } from "../../../core/usage/types.js";
import { parseResetTime, toFiniteNumber } from "../../../core/usage/utils.js";

const PLAN_CODE_LABELS: Record<string, string> = {
  lite: "Lite Monthly Plan",
  standard: "Standard Monthly Plan",
  pro: "Pro Monthly Plan",
  max: "Max Monthly Plan",
  "lite:year": "Lite Annual Plan",
  "standard:year": "Standard Annual Plan",
  "pro:year": "Pro Annual Plan",
  "max:year": "Max Annual Plan",
};

export function formatTokenPlanItemLabel(name?: string, index = 0): string {
  const raw = typeof name === "string" ? name.trim() : "";
  if (!raw) {
    return index === 0 ? "Plan Tokens" : `Plan Tokens (${index + 1})`;
  }
  const lower = raw.toLowerCase();
  if (lower === "compensation_total_token" || lower.includes("compensation")) {
    return "Compensation Tokens";
  }
  if (lower.includes("5h") || lower.includes("five_hour") || lower.includes("session")) {
    return "Session (5h) Tokens";
  }
  if (lower.includes("week")) {
    return "Weekly Tokens";
  }
  if (lower.includes("month")) {
    return "Monthly Tokens";
  }
  if (lower === "total_token" || lower === "plan_token" || lower === "token_plan" || lower === "default") {
    return "Plan Tokens";
  }
  const words = raw
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  const title = words.join(" ");
  if (title.toLowerCase().includes("token")) {
    return title.replace(/\bToken$/i, "Tokens");
  }
  return `${title} Tokens`;
}

export function parseMimoPlatformTokenPlanResponse(
  usageData: any,
  detailData?: any,
  fallbackPlanName: string = "Xiaomi MiMo Token Plan"
): RawProviderQuotaResult {
  const planCode = typeof detailData?.planCode === "string" ? detailData.planCode.trim() : "";
  const rawPlanName = typeof detailData?.planName === "string" ? detailData.planName.trim() : "";
  const mappedCodeLabel = planCode ? PLAN_CODE_LABELS[planCode] || PLAN_CODE_LABELS[planCode.toLowerCase()] : "";
  const planTitle = mappedCodeLabel || rawPlanName || fallbackPlanName;
  const periodResetAt = parseResetTime(detailData?.currentPeriodEnd);

  const items: any[] = Array.isArray(usageData?.usage?.items)
    ? usageData.usage.items
    : Array.isArray(usageData?.items)
    ? usageData.items
    : [];

  const quotas: Record<string, RawQuotaBucket> = {};
  items.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const itemName = typeof item.name === "string" ? item.name : "";
    const hasLimit = Number.isFinite(toFiniteNumber(item.limit, NaN));
    const hasUsed = Number.isFinite(toFiniteNumber(item.used, NaN));
    const limit = hasLimit ? Math.max(0, toFiniteNumber(item.limit, 0)) : NaN;
    const used = hasUsed ? Math.max(0, toFiniteNumber(item.used, 0)) : NaN;
    const rawPercent = toFiniteNumber(item.percent, NaN);

    if (itemName === "compensation_total_token" && limit === 0) {
      return;
    }

    if (!Number.isFinite(limit) && !Number.isFinite(rawPercent)) {
      return;
    }

    let remainingPercentage = 0;
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
      remainingPercentage = Math.max(0, Math.min(100, Math.round(((limit - used) / limit) * 100)));
    } else if (Number.isFinite(rawPercent)) {
      const usedPct = rawPercent <= 1 ? rawPercent * 100 : rawPercent;
      remainingPercentage = Math.max(0, Math.min(100, Math.round(100 - usedPct)));
    }

    const totalVal = Number.isFinite(limit) && limit > 0 ? limit : 100;
    const usedVal =
      Number.isFinite(used) && Number.isFinite(limit) && limit > 0
        ? used
        : Math.max(0, totalVal - remainingPercentage);
    const remainingVal = Math.max(0, totalVal - usedVal);
    const itemResetAt = parseResetTime(item.resetAt ?? item.resetTime ?? item.nextResetTime) ?? periodResetAt;
    const displayName = formatTokenPlanItemLabel(itemName, idx);
    const bucketKey = itemName ? `token_plan_${itemName}` : `token_plan_${idx}`;

    quotas[bucketKey] = {
      displayName,
      used: usedVal,
      total: totalVal,
      remaining: remainingVal,
      remainingPercentage,
      resetAt: itemResetAt,
      unlimited: false,
      recurring: itemName !== "compensation_total_token",
    };
  });

  if (Object.keys(quotas).length === 0) {
    if (detailData?.expired) {
      return {
        plan: `${planTitle} (Expired)`,
        message: "Xiaomi MiMo Token Plan subscription has expired.",
        quotas: {},
      };
    }
    return {
      plan: planTitle,
      message: "No active Token Plan quota found on mimo.mi.com.",
      quotas: {},
    };
  }

  return {
    plan: detailData?.expired ? `${planTitle} (Expired)` : planTitle,
    quotas,
  };
}
