import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { isAffiliateAdmin } from "@/lib/affiliate/admin";
import { CepErrors } from "@/components/cep-errors";

export const metadata: Metadata = { title: "CEP errors", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function CepErrorsPage() {
  if (!isAffiliateAdmin(await getSessionUser())) redirect("/profile");
  return <CepErrors />;
}
