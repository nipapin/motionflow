"use client";

import { useState, type FormEvent } from "react";
import { ArrowDown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { AdminPurchaseTransferPreview } from "@/lib/admin-users-shared";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const errorMessages: Record<string, string> = {
  FORBIDDEN: "You no longer have permission to transfer purchases.",
  SAME_ACCOUNT: "The destination must be a different account.",
  SOURCE_NOT_FOUND: "The source account no longer exists.",
  TARGET_NOT_FOUND: "No user has that destination ID.",
  PURCHASE_NOT_FOUND: "That purchase ID does not belong to this account.",
  NO_PURCHASES: "This account has no purchases to transfer.",
  SELECTION_CHANGED: "The accounts or purchases changed. Review the transfer again.",
};

function parseId(value: string) {
  const id = Number(value.trim());
  return /^\d+$/.test(value.trim()) && Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function AdminPurchaseTransferDialog({
  userId,
  initialPurchaseId,
  onClose,
  onTransferred,
}: {
  userId: number;
  initialPurchaseId: number | null;
  onClose: () => void;
  onTransferred: () => void;
}) {
  const [scope, setScope] = useState("single");
  const [purchaseId, setPurchaseId] = useState(initialPurchaseId?.toString() ?? "");
  const [targetId, setTargetId] = useState("");
  const [preview, setPreview] = useState<AdminPurchaseTransferPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    const targetUserId = parseId(targetId);
    const selectedPurchaseId = scope === "all" ? null : parseId(purchaseId);
    if (!targetUserId || targetUserId > 2_147_483_647) {
      setError("Enter a valid destination user ID.");
      return;
    }
    if (targetUserId === userId) {
      setError(errorMessages.SAME_ACCOUNT);
      return;
    }
    if (scope === "single" && selectedPurchaseId === null) {
      setError("Enter a valid purchase ID.");
      return;
    }

    setBusy(true);
    try {
      const body = preview
        ? { action: "transfer", targetUserId, purchaseId: selectedPurchaseId, snapshot: preview.snapshot }
        : { action: "preview", targetUserId, purchaseId: selectedPurchaseId };
      const response = await fetch(`/api/admin/users/${userId}/purchases/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json() as {
        error?: string;
        preview?: AdminPurchaseTransferPreview;
        transferred?: number;
      };
      if (!response.ok) {
        setError(errorMessages[data.error ?? ""] ?? "Could not transfer purchases. Try again.");
        if (response.status === 404 || response.status === 409) setPreview(null);
        return;
      }
      if (preview && data.transferred) {
        toast.success(`${data.transferred} ${data.transferred === 1 ? "purchase" : "purchases"} transferred to #${targetUserId}`);
        onTransferred();
        onClose();
        return;
      }
      if (data.preview) setPreview(data.preview);
    } catch (err) {
      console.error("[admin purchase transfer]", err);
      setError("The request could not be completed. Review the transfer before trying again.");
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => {
      if (!open && !busy) onClose();
    }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto" showCloseButton={!busy}>
        <form className="space-y-5" onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>Transfer purchases</DialogTitle>
            <DialogDescription>Move marketplace purchases from account #{userId} to another user.</DialogDescription>
          </DialogHeader>
          {preview ? (
            <div className="space-y-3 rounded-lg border p-4">
              <p className="text-sm font-medium">
                {preview.purchaseId === null
                  ? `All purchases (${preview.purchaseCount})`
                  : `Purchase #${preview.purchaseId}`}
              </p>
              <div className="space-y-2 border-t pt-3 text-sm">
                {[preview.source, preview.target].map((account, index) => (
                  <div key={account.id} className="min-w-0">
                    {index === 1 && <ArrowDown className="mb-2 size-4 text-muted-foreground" aria-hidden />}
                    <p className="font-medium">{index === 0 ? "From" : "To"} #{account.id} · {account.name}</p>
                    <p className="break-all text-muted-foreground">{account.email}</p>
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">Purchase codes and statuses are kept. Access moves when you confirm.</p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="transfer-purchase-target">Destination user ID</Label>
                <Input id="transfer-purchase-target" value={targetId} inputMode="numeric"
                  onChange={(event) => setTargetId(event.target.value)} disabled={busy} required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="transfer-purchase-scope">Purchases to transfer</Label>
                <Select value={scope} onValueChange={setScope} disabled={busy}>
                  <SelectTrigger id="transfer-purchase-scope" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="single">One purchase by ID</SelectItem>
                    <SelectItem value="all">All purchase records</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {scope === "single" && (
                <div className="space-y-1.5">
                  <Label htmlFor="transfer-purchase-id">Purchase ID</Label>
                  <Input id="transfer-purchase-id" value={purchaseId} inputMode="numeric"
                    onChange={(event) => setPurchaseId(event.target.value)} disabled={busy} required />
                </div>
              )}
            </div>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => {
              if (!preview) onClose();
              else { setPreview(null); setError(null); }
            }}>
              {preview ? "Back" : "Cancel"}
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {preview ? "Confirm transfer" : "Review transfer"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
