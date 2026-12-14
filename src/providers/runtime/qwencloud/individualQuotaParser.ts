import type { RawQuotaBucket } from "../../../core/usage/types.js";
import { parseResetTime, toFiniteNumber } from "../../../core/usage/utils.js";
import {
  isCookieAuthFailure,
  unwrapGatewayData,
  type ParsedQwenPlanResult,
} from "./quotaParsers.js";

function findSpecQuotaConfig(quotaConfigData: any, specCode?: string): Record<string, any> | undefined {
  if (!quotaConfigData || typeof quotaConfigData !== "object") return undefined;

  const list = Array.isArray(quotaConfigData)
    ? quotaConfigData
    : Array.isArray(quotaConfigData.list)
    ? quotaConfigData.list
    : Array.isArray(quotaConfigData.items)
    ? quotaConfigData.items
    : Array.isArray(quotaConfigData.configs)
    ? quotaConfigData.configs
    : Array.isArray(quotaConfigData.specList)
    ? quotaConfigData.specList
    : null;

  if (list) {
    if (specCode) {
      const target = specCode.toLowerCase();
      const matched = list.find(
        (item: any) =>
          item &&
          typeof item === "object" &&
          String(item.specCode ?? item.SpecCode ?? item.code ?? "").toLowerCase() === target
      );
      if (matched) return matched;
    }
    return list.find((item: any) => item && typeof item === "object");
  }

  if (specCode && quotaConfigData[specCode] && typeof quotaConfigData[specCode] === "object") {
    return quotaConfigData[specCode];
  }

  return quotaConfigData;
}

function buildPercentageOrCreditBucket(opts: {
  label: string;
  usedPctRaw: unknown;
  creditLimitRaw?: unknown;
  resetAtRaw?: unknown;
}): RawQuotaBucket | null {
  const usedPctNum = toFiniteNumber(opts.usedPctRaw, NaN);
  if (!Number.isFinite(usedPctNum)) return null;

  const clampedUsedPct = Math.max(0, Math.min(100, usedPctNum));
  const remainingPercentage = Math.max(0, Math.min(100, Math.round(100 - clampedUsedPct)));
  const resetAt = parseResetTime(opts.resetAtRaw);

  const creditLimit = toFiniteNumber(opts.creditLimitRaw, NaN);
  if (Number.isFinite(creditLimit) && creditLimit > 0) {
    const used = Math.round((clampedUsedPct / 100) * creditLimit);
    const remaining = Math.max(0, creditLimit - used);
    return {
      displayName: `${opts.label} Credits`,
      used,
      total: creditLimit,
      remaining,
      remainingPercentage,
      resetAt,
      unlimited: false,
      recurring: true,
    };
  }

  const roundedUsedPct = Math.round(clampedUsedPct);
  return {
    displayName: opts.label,
    used: roundedUsedPct,
    total: 100,
    remaining: Math.max(0, 100 - roundedUsedPct),
    remainingPercentage,
    resetAt,
    unlimited: false,
    recurring: true,
  };
}

export function parseIndividualTokenPlanResponse(
  usageJson: any,
  subJson?: any,
  quotaConfigJson?: any
): ParsedQwenPlanResult {
  if (
    isCookieAuthFailure(200, usageJson) ||
    isCookieAuthFailure(200, subJson) ||
    isCookieAuthFailure(200, quotaConfigJson)
  ) {
    return { quotas: {}, authExpired: true };
  }

  const usageData = unwrapGatewayData(usageJson) || {};
  const subRaw = unwrapGatewayData(subJson);
  const subData = Array.isArray(subRaw)
    ? subRaw[0]
    : Array.isArray(subRaw?.list)
    ? subRaw.list[0]
    : subRaw?.subscription && typeof subRaw.subscription === "object"
    ? subRaw.subscription
    : subRaw || {};
  const quotaConfigData = unwrapGatewayData(quotaConfigJson);

  const specCode =
    typeof (subData?.specCode ?? usageData?.specCode ?? subData?.SpecCode) === "string"
      ? String(subData?.specCode ?? usageData?.specCode ?? subData?.SpecCode).trim()
      : undefined;

  const specDisplay =
    typeof (subData?.specName ?? subData?.planName ?? subData?.packageName ?? specCode) === "string"
      ? String(subData?.specName ?? subData?.planName ?? subData?.packageName ?? specCode).trim()
      : undefined;

  const matchedCfg = findSpecQuotaConfig(quotaConfigData, specCode);
  const quotas: Record<string, RawQuotaBucket> = {};

  const sessionBucket = buildPercentageOrCreditBucket({
    label: "Session (5h)",
    usedPctRaw: usageData?.per5HourPercentage ?? usageData?.fiveHourPercentage,
    creditLimitRaw:
      matchedCfg?.per5HourCredit ??
      matchedCfg?.per5HourLimit ??
      matchedCfg?.fiveHourCredit ??
      matchedCfg?.sessionCredit ??
      matchedCfg?.credit5h,
    resetAtRaw:
      usageData?.per5HourResetTime ??
      usageData?.next5HourResetTime ??
      usageData?.fiveHourResetTime ??
      subData?.per5HourResetTime,
  });
  if (sessionBucket) {
    quotas["session_5h"] = sessionBucket;
  }

  const weeklyBucket = buildPercentageOrCreditBucket({
    label: "Weekly (7d)",
    usedPctRaw: usageData?.per1WeekPercentage ?? usageData?.weeklyPercentage,
    creditLimitRaw:
      matchedCfg?.per1WeekCredit ??
      matchedCfg?.per1WeekLimit ??
      matchedCfg?.weeklyCredit ??
      matchedCfg?.credit7d,
    resetAtRaw:
      usageData?.per1WeekResetTime ??
      usageData?.next1WeekResetTime ??
      usageData?.weeklyResetTime ??
      subData?.per1WeekResetTime,
  });
  if (weeklyBucket) {
    quotas["weekly_7d"] = weeklyBucket;
  }

  const monthlyBucket = buildPercentageOrCreditBucket({
    label: "Monthly",
    usedPctRaw:
      usageData?.per1MonthPercentage ??
      usageData?.perMonthPercentage ??
      usageData?.monthlyPercentage,
    creditLimitRaw:
      matchedCfg?.per1MonthCredit ??
      matchedCfg?.perMonthCredit ??
      matchedCfg?.monthlyCredit ??
      matchedCfg?.per1MonthLimit ??
      matchedCfg?.creditLimit,
    resetAtRaw:
      usageData?.per1MonthResetTime ??
      usageData?.monthlyResetTime ??
      subData?.nextCycleFlushTime ??
      subData?.endTime ??
      subData?.expireTime,
  });
  if (monthlyBucket) {
    quotas["monthly"] = monthlyBucket;
  }

  const hasQuotas = Object.keys(quotas).length > 0;
  const plan = hasQuotas
    ? specDisplay
      ? `Token Plan (${specDisplay})`
      : "Token Plan"
    : undefined;

  return { plan, quotas };
}
