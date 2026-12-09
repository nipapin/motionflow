import { headers } from "next/headers";
import { SpunkramLanguageProvider, SpunkramText } from "@/components/spunkram-language";
import { NavbarWithOffset } from "@/components/Navbar";
import { Hero } from "@/components/Hero";
import { OtherProjects, Projects } from "@/components/Projects";
import { Showcase } from "@/components/Showcase";
import { Testimonials } from "@/components/Testimonials";
import { Pricing } from "@/components/Pricing";
import { FAQ } from "@/components/FAQ";
import { Contact } from "@/components/Contact";
import { CepExtensionAuthDialog } from "@/components/cep-extension-auth-dialog";
import { SpunkramBuyExtraCredits } from "@/components/spunkram-buy-extra-credits";
import type { Project, ProjectApp } from "@/lib/data";
import type { Product } from "@/lib/product-types";
import { getSpunkramStorefrontItems } from "@/lib/market-items";
import { productCardVideoSrc, productSoftwareLabel, productThumbnailUrl } from "@/lib/product-ui";
import { SPUNKRAM_RESOLVE_ITEM_ID } from "@/lib/spunkram-projects";
import { readLatestManifestFromR2 } from "@/lib/spunkram-release";
import { getSpunkramLibraryOffer } from "@/lib/spunkram-library-offer";
import { getSpunkramExtraGenPacks, SPUNKRAM_AUTHOR_ID, spunkramPricesForEnvironment } from "@/lib/spunkram-paddle-config";
import { normalizeCepClient } from "@/lib/cep-client-registry";
import { getSpunkramCurrentPlan } from "@/lib/spunkram-current-plan";
import { extraCheckoutBuyer } from "@/lib/spunkram-extra-checkout";
import { isSpunkramSandboxBuyer, spunkramSourceForBuyer } from "@/lib/paddle-actual";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { PaddleProvider } from "@/lib/paddle";
import { getSpunkramCheckoutClientToken, isSpunkramCheckoutEnabled, spunkramLocalSandbox } from "@/lib/spunkram-paddle-credentials";

function toProjectApp(product: Product): ProjectApp | null {
  const label = productSoftwareLabel(product);
  if (label === "Premiere Pro" || label === "After Effects" || label === "DaVinci Resolve") return label;
  return null;
}

function toProject(product: Product, itemPath: string): Project | null {
  const app = toProjectApp(product);
  if (!app) return null;

  const priceValue = Number(product.discount_price ?? product.price);
  return {
    id: String(product.id),
    title: product.name || `Project ${product.id}`,
    app,
    price: Number.isFinite(priceValue) ? priceValue : 0,
    previewVideo: productCardVideoSrc(product, { allowLegacyFileFallback: false }),
    coverImage: productThumbnailUrl(product) || "/project-cover.png",
    href: `${itemPath}/${product.id}`,
  };
}

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string; client?: string; extraCheckout?: string }>;
}) {
  const { code, client: clientRaw, extraCheckout } = await searchParams;
  const requestHeaders = await headers();
  const host = (requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host"))
    ?.split(",")[0]?.trim().toLowerCase().split(":")[0];
  const itemPath = host === "spunkram.motionflow.pro" ? "/item" : "/spunkram/item";
  const userPromise = getSessionUser();
  const [items, extraBuyerId, currentPlan, extensionRelease] = await Promise.all([
    getSpunkramStorefrontItems(),
    extraCheckoutBuyer(extraCheckout),
    userPromise.then((user) => user ? getSpunkramCurrentPlan(user.id) : null).catch((error) => {
      console.error("[spunkram] current plan unavailable", error);
      return "unavailable" as const;
    }),
    readLatestManifestFromR2("spunkram").catch((error) => {
      console.error("[spunkram] extension release unavailable", error);
      return null;
    }),
  ]);
  const user = currentPlan === null ? await userPromise : null;
  const offer = user ? await (async () => {
    const source = spunkramSourceForBuyer(user.id);
    const priceId = spunkramPricesForEnvironment(source.environment, source.account).ai_toolkit.yearly;
    if (!await isSpunkramCheckoutEnabled()) return null;
    return getSpunkramLibraryOffer(user.id, source, priceId);
  })().catch((error) => {
    console.error("[spunkram] library offer unavailable", error);
    return null;
  }) : null;

  const resolveItem = items.find((item) => item.id === SPUNKRAM_RESOLVE_ITEM_ID);
  const resolveProject = resolveItem ? toProject(resolveItem, itemPath) : null;
  const projects = items
    .map((item) => toProject(item, itemPath))
    .filter((item): item is Project => item != null && item.app !== "DaVinci Resolve")
    .sort((a, b) => {
      const priority = (project: Project) => {
        if (project.price === 0) return 0;
        if (project.id === "1138") return 1;
        if (project.id === "414") return 2;
        return 3;
      };
      return priority(a) - priority(b);
    });

  let extraCheckoutDialog = null;
  if (extraBuyerId !== null) {
    const source = spunkramSourceForBuyer(extraBuyerId);
    const [user, storefrontEnabled] = await Promise.all([
      userPromise, isSpunkramCheckoutEnabled(),
    ]);
    const packs = getSpunkramExtraGenPacks(source.environment, source.account);
    extraCheckoutDialog = <SpunkramBuyExtraCredits buyerId={extraBuyerId} packs={packs} />;
    const usingParentCheckout = spunkramLocalSandbox ||
      (source.environment === "sandbox" ? user?.id === extraBuyerId && isSpunkramSandboxBuyer(extraBuyerId) : storefrontEnabled);
    if (!usingParentCheckout) {
      const clientToken = await getSpunkramCheckoutClientToken(source.account, source.environment);
      extraCheckoutDialog = <PaddleProvider token={clientToken} environment={source.environment}>
        {extraCheckoutDialog}
      </PaddleProvider>;
    }
  }

  return (
    <SpunkramLanguageProvider>
    <div className="min-w-0">
      <CepExtensionAuthDialog
        initialCode={code ?? ""}
        initialClient={normalizeCepClient(clientRaw)}
      />
      {extraCheckoutDialog}
      <NavbarWithOffset
        topClassName="top-3"
        position="sticky"
        className="mt-6"
      />
      <main className="relative z-1">
        {offer && (
          <div className="mx-auto mb-3 max-w-7xl px-5 sm:px-8">
            <section
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl border border-[#a04fe1] bg-[#341071] bg-clip-padding px-5 py-4 text-white shadow-[0_6px_24px_-15px_#b33affbf] sm:px-6"
              style={{
                backgroundImage:
                  "linear-gradient(90deg, rgb(24 7 53 / 0.5), transparent 76%), " +
                  "radial-gradient(ellipse 48% 175% at 100% 0%, rgb(245 94 218 / 0.86), transparent 72%), " +
                  "radial-gradient(ellipse 62% 190% at 82% 120%, rgb(125 31 255 / 0.84), transparent 74%), " +
                  "linear-gradient(105deg, #251047 0%, #421093 57%, #7519c4 100%)",
              }}
            >
              <div>
                <h2 className="text-xl font-black leading-none tracking-tight sm:text-[26px]">
                  <SpunkramText>{"Up to 40% off Editor AI"}</SpunkramText>
                </h2>
                <p className="mt-0.5 text-sm leading-snug text-white/95">
                  <SpunkramText>{"Your Spunkram Library purchase unlocks 40% off your first year."}</SpunkramText>
                </p>
              </div>
              <a href="#pricing" className="inline-flex min-h-9 shrink-0 items-center gap-2 rounded-lg bg-linear-to-br from-fuchsia-100 via-fuchsia-200 to-violet-300 px-3.5 py-1.5 text-sm font-bold text-[#2d0b50] shadow-[0_3px_14px_#29074b55] transition-[filter] hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">
                <SpunkramText>{"Get Now"}</SpunkramText>
                <span aria-hidden="true">↓</span>
              </a>
            </section>
          </div>
        )}
        <Hero extensionVersion={extensionRelease?.version} />
        <Projects projects={projects} />
        <Showcase />
        <Pricing currentPlan={currentPlan} libraryOfferPercent={offer?.percent} />
        <Testimonials />
        <FAQ />
        <Contact />
        {resolveProject && <OtherProjects project={resolveProject} />}
      </main>
    </div>
    </SpunkramLanguageProvider>
  );
}
