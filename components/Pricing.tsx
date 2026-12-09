"use client";

import { SpunkramText, useSpunkramLanguage } from "@/components/spunkram-language";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { SpunkramCurrentPlan } from "@/lib/spunkram-current-plan";
import { useAuth } from "@/components/auth-provider";
import {
  spunkramSubscriptionTiers,
  type SpunkramSubscriptionTier,
  type SpunkramSubscriptionTierId,
} from "@/lib/data";
import { usePaddle } from "@/lib/paddle";
import { SPUNKRAM_AUTHOR_ID, SPUNKRAM_SUBSCRIPTION_PRICE_IDS } from "@/lib/spunkram-paddle-config";

type BillingPeriod = "monthly" | "yearly";
type PaidTier = Exclude<SpunkramSubscriptionTierId, "free">;
type PlanQuote = { quote: string; dueToday: string; dueCurrency: string; nextAmount: string; nextCurrency: string };
type PlanChange = { tier: PaidTier; billing: BillingPeriod; preview: PlanQuote | null };

function formatPaddleAmount(minor: string, currency: string, locale: string) {
  const format = new Intl.NumberFormat(locale, { style: "currency", currency });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(Number(minor) / 10 ** digits);
}

const PRICING_DISPLAY_ORDER: SpunkramSubscriptionTierId[] = ["free", "ai_toolkit", "library"];

function tierDisplayPrice(tier: SpunkramSubscriptionTier, billing: BillingPeriod) {
  if (tier.id === "free") {
    return {
      amount: 0,
      billingNote: "No credit card required",
    };
  }
  if (billing === "monthly") {
    return {
      amount: tier.monthlyPrice,
      billingNote: "Billed monthly",
    };
  }
  return {
    amount: tier.yearlyPrice / 12,
    billingNote: "Billed yearly · ${amount} upfront",
    billingAmount: `$${Math.round(tier.yearlyPrice)}`,
  };
}

export function Pricing({ currentPlan, libraryOfferPercent }: {
  currentPlan: SpunkramCurrentPlan | "unavailable";
  libraryOfferPercent?: number;
}) {
  const { language, t } = useSpunkramLanguage();
  const router = useRouter();
  const { paddle, ready, subscribe } = usePaddle();
  const { user, openSignIn } = useAuth();
  const plan = currentPlan === "unavailable" ? null : currentPlan;
  const [selectedBilling, setBilling] = useState<BillingPeriod | null>(null);
  const billing = selectedBilling ?? plan?.billing ?? "yearly";
  const [change, setChange] = useState<PlanChange | null>(null);
  const [changingPlan, setChangingPlan] = useState(false);
  const [changeError, setChangeError] = useState<{ message: string; canRetry: boolean } | null>(null);
  const changeRequest = useRef(false);
  const [openingTier, setOpeningTier] = useState<SpunkramSubscriptionTierId | null>(null);
  const awaitingCheckout = useRef(false);
  const checkoutAttempt = useRef<string | null>(null);

  useEffect(() => {
    return subscribe((event) => {
      if (!awaitingCheckout.current) return;
      if (event.name === "checkout.completed") {
        awaitingCheckout.current = false;
        checkoutAttempt.current = null;
        setOpeningTier(null);
        paddle?.Checkout.close();
        toast.success(t("Payment successful! Your subscription is activating…"));
        const transactionId = event.data?.transaction_id ?? null;
        void (async () => {
          if (transactionId) {
            try {
              await fetch("/api/me/subscriptions/claim", {
                method: "POST",
                credentials: "include",
                cache: "no-store",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ transactionId }),
              });
            } catch (err) {
              console.warn(
                "[spunkram-pricing] claim endpoint failed; relying on Paddle webhook:",
                err,
              );
            }
          }
          router.refresh();
        })();
      }
      if (event.name === "checkout.error") {
        awaitingCheckout.current = false;
        releaseCheckout();
        setOpeningTier(null);
        toast.error(t("Checkout error. Please try again."));
      }
      if (event.name === "checkout.closed") {
        awaitingCheckout.current = false;
        releaseCheckout();
        setOpeningTier(null);
      }
    });
  }, [subscribe, paddle, router, t]);

  function releaseCheckout() {
    const attemptId = checkoutAttempt.current;
    checkoutAttempt.current = null;
    if (!attemptId) return;
    void fetch("/api/spunkram/subscription-checkout", {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attemptId }),
    }).catch(() => {});
  }

  const openSubscribeCheckout = async (tierId: SpunkramSubscriptionTierId) => {
    if (openingTier !== null) return;
    if (!user) {
      openSignIn("signin");
      return;
    }

    if (!paddle) {
      toast.error(
        t(ready ? "Checkout is not ready yet. Please try again." : "Checkout is still loading…"),
      );
      return;
    }

    setOpeningTier(tierId);

    try {
      const attemptId = crypto.randomUUID();
      const response = await fetch("/api/spunkram/subscription-checkout", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId, tier: tierId, billing,
          expectLibraryOffer: !!libraryOfferPercent && tierId === "ai_toolkit" && billing === "yearly",
        }),
      });
      const result = await response.json();
      if (result.error === "subscription_active") {
        setOpeningTier(null);
        router.refresh();
        toast.info(t("Your current plan has been refreshed."));
        return;
      }
      if (result.error === "checkout_pending") {
        setOpeningTier(null);
        toast.info("A Spunkram checkout is already open. Finish or close it before trying again.");
        return;
      }
      if (result.error === "library_offer_unavailable") {
        setOpeningTier(null);
        router.refresh();
        toast.info(t("Your offer has changed. Review the price and try again."));
        return;
      }
      if (!response.ok) throw new Error(result.error ?? "Could not start checkout");
      const priceId = SPUNKRAM_SUBSCRIPTION_PRICE_IDS[tierId][billing];
      if (!result.transactionId && (!result.preview || !priceId?.startsWith("pri_"))) {
        throw new Error("Subscription checkout is not configured");
      }
      checkoutAttempt.current = result.transactionId ? attemptId : null;
      awaitingCheckout.current = true;
      paddle.Checkout.open({
        settings: {
          displayMode: "overlay",
          theme: "light",
          allowLogout: false,
          ...(result.libraryOfferApplied ? { allowDiscountRemoval: false, showAddDiscounts: false } : {}),
        },
        customer: { email: user.email ?? undefined },
        ...(result.transactionId ? { transactionId: result.transactionId } : {
          items: [{ priceId, quantity: 1 }],
          customData: {
          buyer_id: String(user.id),
          kind: "spunkram_subscription",
          author_id: String(SPUNKRAM_AUTHOR_ID),
          billingPeriod: billing,
          tier: tierId,
          },
        }),
      });
    } catch (err) {
      awaitingCheckout.current = false;
      releaseCheckout();
      setOpeningTier(null);
      console.error("[spunkram-pricing] paddle checkout open failed:", err);
      toast.error(t("Could not open checkout. Please try again."));
    }
  };

  async function requestPlanChange(target: PlanChange, confirm = false) {
    if (changeRequest.current) return;
    changeRequest.current = true;
    setChange(target);
    setChangeError(null);
    setChangingPlan(true);
    try {
      const response = await fetch("/api/spunkram/subscription-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tier: target.tier, billing: target.billing, quote: confirm ? target.preview?.quote : undefined }),
      });
      const result = await response.json();
      if (!response.ok) {
        setChange({ ...target, preview: null });
        setChangeError({ message: result.error, canRetry: response.status >= 500 || response.status === 429 });
        return;
      }
      if (result.ok) {
        setChange(null);
        toast.success(t("Your Spunkram plan has been updated."));
        router.refresh();
        return;
      }
      setChange({ ...target, preview: result });
      if (result.changed) setChangeError({ message: "The billing amounts changed. Review them before confirming.", canRetry: true });
    } catch (error) {
      setChange({ ...target, preview: null });
      setChangeError({ message: "Could not load the plan change.", canRetry: true });
      console.error("[spunkram-pricing] plan change failed", error);
    } finally {
      changeRequest.current = false;
      setChangingPlan(false);
    }
  }

  return (
    <section
      id="pricing"
      className="relative scroll-mt-20 overflow-hidden py-24 sm:py-28"
    >
      <div
        className="pricing-section-ambient pointer-events-none absolute left-1/2 top-[46%] z-0 h-[min(28rem,88vw)] w-[min(48rem,130vw)] -translate-x-1/2 -translate-y-1/2 opacity-80 light:opacity-55"
        aria-hidden="true"
      >
        <div
          className="pointer-events-none h-full w-full blur-3xl sm:blur-[88px]"
          style={{
            background:
              "radial-gradient(ellipse 62% 54% at 50% 50%, rgb(124 77 255 / 0.34) 0%, rgb(167 139 250 / 0.14) 44%, rgb(124 77 255 / 0.05) 58%, transparent 72%)",
          }}
        />
      </div>
      <div className="relative z-1 max-w-6xl mx-auto px-5 sm:px-8 pointer-events-auto">
        <div className="text-center max-w-xl mx-auto">
          <h2 className="text-2xl sm:text-3xl md:text-4xl font-semibold tracking-tight text-foreground"><SpunkramText>{"Choose your plan"}</SpunkramText></h2>
          <p className="mt-2 text-muted"><SpunkramText>{"Get the full Spunkram library or add AI Tools for image, video, and audio generation. Cancel anytime."}</SpunkramText></p>
        </div>

        {currentPlan === "unavailable" && (
          <div role="status" className="mt-6 text-center text-sm text-muted">
            {t("Could not load your current plan.")}{" "}
            <button type="button" className="underline" onClick={() => router.refresh()}>{t("Try again")}</button>
          </div>
        )}

        <div className="relative z-[2] mt-8 flex justify-center pointer-events-auto">
          <div className="relative z-[2] inline-flex items-center gap-0.5 rounded-2xl p-0.5 card">
            <button
              type="button"
              aria-pressed={billing === "monthly"}
              onClick={() => setBilling("monthly")}
              className={`px-4 py-1.5 rounded-xl text-sm font-medium transition ${
                billing === "monthly"
                  ? "bg-brand-violet-soft text-white shadow-[inset_0_1px_0_0_rgb(255_255_255/0.22)]"
                  : "text-muted hover:text-foreground"
              }`}
            ><SpunkramText>{"Monthly"}</SpunkramText></button>
            <button
              type="button"
              aria-pressed={billing === "yearly"}
              onClick={() => setBilling("yearly")}
              className={`flex items-center gap-2 rounded-xl px-4 py-1.5 text-sm font-medium transition ${
                billing === "yearly"
                  ? "bg-brand-violet-soft text-white shadow-[inset_0_1px_0_0_rgb(255_255_255/0.22)]"
                  : "text-muted hover:text-foreground"
              }`}
            ><SpunkramText>{"Yearly"}</SpunkramText></button>
          </div>
        </div>

        <div className="mt-12 grid gap-6 md:grid-cols-3 max-w-6xl mx-auto">
          {PRICING_DISPLAY_ORDER.map((tierId) => {
            const tier = spunkramSubscriptionTiers.find((t) => t.id === tierId);
            if (!tier) return null;
            const { amount, billingNote, billingAmount } = tierDisplayPrice(tier, billing);
            const offerPercent = !plan && tier.id === "ai_toolkit" && billing === "yearly" ? libraryOfferPercent : undefined;
            const firstYearPrice = offerPercent ? Math.round(tier.yearlyPrice * (100 - offerPercent)) / 100 : undefined;
            const monthlyPrice = firstYearPrice === undefined ? amount.toFixed(1) : (firstYearPrice / 12).toFixed(2);
            const isOpening = openingTier === tier.id;
            const isFree = tier.id === "free";
            const isCurrent = plan?.tier === tier.id && (!plan.billing || plan.billing === billing);
            const planChangeUnavailable = !!plan && !plan.canChange;
            const highlight = plan ? isCurrent : tier.highlight;

            return (
              <div key={tier.id} className="relative flex h-full flex-col">
                {(isCurrent || highlight) && (
                  <div className="pointer-events-none absolute left-1/2 top-0 z-[2] -translate-x-1/2 -translate-y-1/2">
                    <span className="inline-flex items-center rounded-full border border-brand-500/40 bg-brand-violet px-4 py-1.5 text-xs font-semibold tracking-wide text-white shadow-[0_8px_24px_-12px_rgb(110_60_255/0.75)]"><SpunkramText>{isCurrent ? "Current plan" : "Most Popular"}</SpunkramText></span>
                  </div>
                )}

                <div
                  className={`card relative isolate flex h-full flex-1 flex-col overflow-hidden rounded-[28px] p-8 sm:p-9 ${
                    highlight
                      ? "!border-[3px] !border-brand-500 shadow-[0_0_52px_-10px_rgb(124_77_255/0.8)]"
                      : "border border-brand-500/25"
                  }`}
                >
                <div className="card-sheen-pricing pointer-events-none absolute inset-0 z-0" />

                <div className="relative z-[1] flex h-full flex-1 flex-col">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <h3 className="text-xl font-semibold tracking-tight text-foreground">
                        <SpunkramText>{tier.name}</SpunkramText>
                      </h3>
                      <p className="mt-1 text-sm text-muted">
                        {firstYearPrice === undefined ? (
                          <SpunkramText values={{ amount: billingAmount ?? "" }}>{billingNote}</SpunkramText>
                        ) : (
                          <>
                            <del className="mr-1.5">{billingAmount}</del>
                            <SpunkramText values={{ amount: `$${firstYearPrice.toFixed(2)}` }}>{"First year · ${amount} billed upfront"}</SpunkramText>
                          </>
                        )}
                      </p>
                    </div>
                    {billing === "yearly" && tier.savings && (
                      <span className="shrink-0 rounded-full border border-brand-500/25 bg-brand-500/10 px-2.5 py-1 text-[11px] font-semibold text-brand-500">
                        {offerPercent ? `−${offerPercent}%` : tier.savings}
                      </span>
                    )}
                  </div>

                  <div className="mt-7 flex flex-wrap items-end gap-x-2 gap-y-1">
                    <span className="text-5xl font-semibold leading-none tracking-tight text-foreground tabular-nums">
                      {isFree ? t("Free") : `$${monthlyPrice}`}
                    </span>
                    {!isFree && (
                      <span className="pb-1 text-sm text-subtle">
                        <SpunkramText>{"/ month"}</SpunkramText>
                      </span>
                    )}
                  </div>

                  {offerPercent && (
                    <div className="mt-3 text-sm">
                      <p className="font-semibold text-brand-300">
                        <SpunkramText values={{ percent: String(offerPercent) }}>{"Your personal ${percent}% discount"}</SpunkramText>
                      </p>
                      <p className="mt-1 text-muted">
                        <SpunkramText values={{ amount: billingAmount ?? "" }}>{"Renews at ${amount}/year"}</SpunkramText>
                      </p>
                    </div>
                  )}

                  <div className="mt-7 border-t border-line/60" />

                  <ul className="mt-7 space-y-3.5">
                    {tier.features.map((f) => (
                      <li key={f} className="flex items-start gap-3 text-sm">
                        <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-400/25">
                          <svg
                            className="h-3 w-3"
                            viewBox="0 0 20 20"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M5 10.5l3 3 7-7" />
                          </svg>
                        </span>
                        <span className="text-muted leading-snug"><SpunkramText>{f}</SpunkramText></span>
                      </li>
                    ))}
                  </ul>

                  <div className="mt-8 pt-8 flex flex-1 flex-col justify-end">
                    {isFree ? (
                      <a
                        href="#top"
                        className="block w-full rounded-full border border-line bg-surface/50 px-6 py-3 text-center text-sm font-semibold text-foreground transition hover:bg-surface"
                      ><SpunkramText>{"Get Started Now"}</SpunkramText></a>
                    ) : isCurrent ? (
                      <span className="w-full rounded-full border border-line px-6 py-3 text-center text-sm font-semibold text-muted">
                        {t("Current plan")}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => plan && tier.id !== "free"
                          ? requestPlanChange({ tier: tier.id, billing, preview: null })
                          : openSubscribeCheckout(tier.id)}
                        disabled={openingTier !== null || changingPlan || planChangeUnavailable || currentPlan === "unavailable"}
                        className={`w-full rounded-full px-6 py-3 text-sm font-semibold transition-[background-image,box-shadow] duration-200 disabled:pointer-events-none disabled:opacity-60 ${
                          tier.highlight
                            ? "bg-brand-violet hover:bg-brand-violet-hover text-white shadow-[inset_0_1px_0_0_rgb(255_255_255/0.22),0_14px_40px_-22px_rgb(110_60_255/0.65)]"
                            : "border border-line bg-surface/50 text-foreground hover:bg-surface"
                        }`}
                      >
                        <SpunkramText>{isOpening ? "Opening checkout…" : planChangeUnavailable ? "Plan change unavailable" : plan ? "Change plan" : "Get Started Now"}</SpunkramText>
                      </button>
                    )}
                  </div>
                </div>
                </div>
              </div>
            );
          })}
        </div>

        <p className="mt-8 text-center text-xs text-subtle"><SpunkramText>{"Secure checkout · Prices in USD · Cancel anytime"}</SpunkramText></p>
      </div>
      <Dialog open={change !== null} onOpenChange={(open) => {
        if (!open && !changingPlan) setChange(null);
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("Change plan")}</DialogTitle>
            <DialogDescription>
              {change && `${t(spunkramSubscriptionTiers.find((tier) => tier.id === change.tier)?.name ?? "")} · ${t(change.billing === "yearly" ? "Yearly" : "Monthly")}`}
              {change?.preview && <span className="mt-2 block">{t("Your new plan takes effect immediately after confirmation.")}</span>}
            </DialogDescription>
          </DialogHeader>
          {change?.preview && (
            <dl className="space-y-2 rounded-xl border border-line p-4 text-sm">
              <div className="flex justify-between gap-4"><dt>{t("Due today")}</dt><dd className="font-semibold">{formatPaddleAmount(change.preview.dueToday, change.preview.dueCurrency, language)}</dd></div>
              <div className="flex justify-between gap-4"><dt>{t("Next payment")}</dt><dd>{formatPaddleAmount(change.preview.nextAmount, change.preview.nextCurrency, language)}</dd></div>
            </dl>
          )}
          {changingPlan && <p role="status" className="text-sm text-muted">{t("Checking billing details…")}</p>}
          {changeError && <p role="alert" className="text-sm text-muted">{t(changeError.message)}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={changingPlan} onClick={() => setChange(null)}>
              {t(changeError?.canRetry === false ? "Close" : "Cancel")}
            </Button>
            {change && changeError?.canRetry !== false && (
              <Button disabled={changingPlan} onClick={() => requestPlanChange(change, !!change.preview)}>
                {t(change.preview ? "Confirm change" : "Try again")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
