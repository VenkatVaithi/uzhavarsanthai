import { useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { ApiError, useCreateOrder, useListProducts, getListProductsQueryKey, getListOrdersQueryKey, type Order } from "@workspace/api-client-react";
import { Trash2, Minus, Plus, ShoppingBag, ArrowRight, ArrowLeft, Sprout, ShieldCheck, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCart } from "../context/cart";
import { trackEvent } from "../lib/analytics";
import { CheckoutRecoveryError, finishCheckoutAttempt, hasSavedCheckoutAttempt, prepareCheckoutAttempt } from "../lib/checkout-attempt";

function checkoutError(error: unknown) {
  if (error instanceof ApiError && error.data && typeof error.data === "object"
      && "error" in error.data && typeof error.data.error === "string") return error.data.error;
  return "We couldn't confirm your order. Your cart has been kept. Retry with the same details to recover the original receipt.";
}

export default function Cart() {
  const { isLoaded, userId } = useAuth();
  if (!isLoaded) return <p className="container mx-auto p-8">Loading checkout…</p>;
  // Reset form/receipt state on account changes; never replay another buyer's
  // capability or display an earlier account's receipt.
  return <CartCheckout key={userId ?? "guest"} scope={userId ? `buyer:${userId}` : "guest"} />;
}

function CartCheckout({ scope }: { scope: string }) {
  const queryClient = useQueryClient();
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { items, removeItem, updateQuantity, clearCart } = useCart();
  const { data: products, isLoading, isFetching, isError, refetch } = useListProducts(undefined, {
    query: { queryKey: getListProductsQueryKey(), staleTime: 0, refetchOnMount: "always", refetchInterval: 30_000, retry: false },
  });
  const checkout = useCreateOrder();
  const [placedOrder, setPlacedOrder] = useState<Order | null>(null);
  const [step, setStep] = useState<"cart" | "checkout">("cart");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [hasSavedAttempt, setHasSavedAttempt] = useState(() => {
    try { return hasSavedCheckoutAttempt(scope); }
    catch { return true; } // Submission reports storage failures without sending.
  });
  // Saved cart snapshots never determine price or availability at checkout.
  const lines = items.map(item => ({
    ...item, current: products?.find(p => p.id === item.product.id),
  }));
  const unavailable = lines.some(l => !l.current?.inStock);
  const invalidQuantity = lines.some(l => !Number.isSafeInteger(l.quantity) || l.quantity < 1 || l.quantity > 999);
  const total = lines.reduce((sum, l) => sum + (l.current?.price ?? 0) * l.quantity, 0);
  const ready = !!products && !isLoading && !isError && !unavailable && !invalidQuantity && !checkout.isPending;

  const handleCheckout = async (event: React.FormEvent) => {
    event.preventDefault();
    if (inFlight.current) return;
    setError("");
    inFlight.current = true;
    try {
      const purchase = {
        buyerName: name.trim(),
        buyerEmail: email.trim(),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        items: items.map(i => ({ productId: i.product.id, quantity: i.quantity })),
      };
      const attempt = await prepareCheckoutAttempt(scope, purchase, ready);
      if (!mounted.current) return;
      setHasSavedAttempt(true);
      const result = await checkout.mutateAsync({ data: { ...purchase, checkoutAttemptKey: attempt.key } });
      if (!mounted.current) return;
      setPlacedOrder(result);
      clearCart();
      // Clear the persisted cart before releasing the key, including when the
      // page closes before the cart provider's effect has run.
      try {
        localStorage.setItem("farm-market-cart", "[]");
        finishCheckoutAttempt(scope, attempt.fingerprint);
      } catch {
        setError("Your order was saved, but browser recovery data could not be cleared. Keep this receipt and check it before placing the same order again.");
      }
      void queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
      trackEvent("order_placed", {
        order_id: result.id, total_amount: result.totalAmount,
        item_count: result.items.length, payment_method: "pay_at_pickup",
      });
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause instanceof CheckoutRecoveryError ? cause.message : checkoutError(cause));
      void refetch();
    } finally {
      inFlight.current = false;
    }
  };

  if (placedOrder) {
    return (
      <div className="container mx-auto px-4 py-16 max-w-2xl text-center">
        <ShieldCheck className="w-12 h-12 text-primary mx-auto mb-4" />
        <h1 className="text-3xl font-serif font-bold mb-3">Order received</h1>
        <p className="mb-4">Thank you, {placedOrder.buyerName}. Your order #{placedOrder.id} has been saved.</p>
        <p className="font-semibold text-lg mb-2">Pay ${placedOrder.totalAmount.toFixed(2)} USD at pickup</p>
        <p className="text-sm text-muted-foreground mb-6">No online payment has been collected. Contact your farmer to arrange pickup.</p>
        <ul className="text-left border rounded-xl p-4 mb-6 space-y-2">
          {placedOrder.items.map((item, index) => (
            <li key={`${item.productId}-${index}`} className="flex justify-between gap-3">
              <span>{item.productName ?? `Product #${item.productId}`} × {item.quantity}</span>
              <span>${(item.quantity * item.priceAtOrder).toFixed(2)}</span>
            </li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground mb-6">Keep this order number. Automatic confirmation emails are not enabled.</p>
        {error && <p role="alert" className="text-destructive text-sm mb-6">{error}</p>}
        <Button asChild className="mr-3"><Link href="/products">Continue shopping</Link></Button>
        <Button asChild variant="outline"><Link href="/orders">My orders</Link></Button>
        <p className="text-xs text-muted-foreground mt-4">Order history is available for purchases placed while logged in.</p>
      </div>
    );
  }
  if (!items.length) {
    return (
      <div className="container mx-auto px-4 py-24 text-center">
        <ShoppingBag className="w-16 h-16 text-muted-foreground/20 mx-auto mb-6" />
        <h1 className="text-3xl font-serif font-bold mb-3">Your cart is empty</h1>
        <p className="text-muted-foreground mb-8">Head to the market and find something fresh.</p>
        <Button asChild size="lg" className="rounded-full px-8"><Link href="/products">Browse the market</Link></Button>
      </div>
    );
  }
  return (
    <div className="container mx-auto px-4 py-12 max-w-3xl">
      <h1 className="text-4xl font-serif font-bold mb-3">{step === "cart" ? "Your Cart" : "Pay-at-pickup checkout"}</h1>
      <p className="text-sm text-muted-foreground mb-8">
        Prices are in USD. Place your order here and pay when you pick it up. No online payment is collected.
      </p>
      {isError && (
        <div role="alert" className="rounded-xl border border-destructive/30 p-4 mb-6 text-sm">
          We couldn&apos;t check current prices and availability. Your saved cart is safe.
          <button className="ml-2 text-primary underline" onClick={() => void refetch()}>Try again</button>
        </div>
      )}
      {!!products && unavailable && (
        <p role="alert" className="bg-muted rounded-xl p-4 mb-6 text-sm">
          Some items are unavailable. Remove them before checkout, or return when stock is available.
        </p>
      )}
      {invalidQuantity && <p role="alert" className="text-destructive mb-4">Quantities must be whole selling units from 1 to 999.</p>}
      <div className="space-y-4 mb-8">
        {lines.map(({ product, current, quantity }) => (
          <div key={product.id} className="flex items-center gap-3 sm:gap-4 p-4 rounded-xl bg-card border border-border">
            <div className="w-12 h-12 sm:w-16 sm:h-16 rounded-lg overflow-hidden bg-muted shrink-0">
              {(current ?? product).imageUrl
                ? <img src={(current ?? product).imageUrl!} alt={(current ?? product).name} className="w-full h-full object-cover" />
                : <Sprout className="m-3 w-6 h-6 text-muted-foreground/30" />}
            </div>
            <div className="flex-1 min-w-0">
              <h2 className="font-serif font-semibold text-sm">{current?.name ?? product.name}</h2>
              <p className="text-xs text-muted-foreground">Per {current?.unit ?? product.unit}</p>
              {current
                ? <p className="text-xs text-primary mt-1">${(current.price * quantity).toFixed(2)} USD</p>
                : <p className="text-xs text-muted-foreground">{isLoading ? "Checking availability…" : "Unavailable"}</p>}
              {current && !current.inStock && <p className="text-xs text-destructive mt-1">Out of stock</p>}
            </div>
            <div className="flex items-center border border-border rounded-full shrink-0">
              <button aria-label={`Decrease ${product.name}`} type="button" disabled={checkout.isPending} onClick={() => updateQuantity(product.id, Math.max(0, Math.floor(quantity) - 1))} className="w-7 h-8 flex justify-center items-center"><Minus className="w-3 h-3" /></button>
              <span className="w-6 text-center text-xs">{quantity}</span>
              <button aria-label={`Increase ${product.name}`} type="button" disabled={!current?.inStock || quantity >= 999 || checkout.isPending} onClick={() => updateQuantity(product.id, Math.floor(quantity) + 1)} className="w-7 h-8 flex justify-center items-center disabled:opacity-40"><Plus className="w-3 h-3" /></button>
            </div>
            <button aria-label={`Remove ${product.name}`} disabled={checkout.isPending} onClick={() => removeItem(product.id)} className="text-muted-foreground hover:text-destructive shrink-0"><Trash2 className="w-4 h-4" /></button>
          </div>
        ))}
      </div>
      <div className="border-t border-border pt-6 mb-6 flex justify-between items-center">
        <div>
          <p className="text-sm text-muted-foreground">Estimated subtotal</p>
          <p className="text-3xl font-serif font-bold">{products && !isError ? `$${total.toFixed(2)} USD` : "—"}</p>
          <p className="text-xs text-muted-foreground mt-1">Pay at pickup. No delivery or shipping is included.</p>
        </div>
        <button disabled={checkout.isPending} onClick={clearCart} className="text-sm text-muted-foreground underline">Clear cart</button>
      </div>
      {step === "cart" ? (
        <Button size="lg" disabled={checkout.isPending || (!hasSavedAttempt && (!ready || isFetching))} onClick={() => { setError(""); setStep("checkout"); }} className="w-full sm:w-auto rounded-full px-8 gap-2">
          {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShoppingBag className="w-4 h-4" />}
          Continue to checkout <ArrowRight className="w-4 h-4" />
        </Button>
      ) : (
        <form onSubmit={handleCheckout} className="space-y-5">
          <div>
            <label htmlFor="checkout-name" className="text-sm font-medium mb-1.5 block">Your name</label>
            <Input id="checkout-name" required autoComplete="name" maxLength={120} value={name} onChange={e => setName(e.target.value)} disabled={checkout.isPending} />
          </div>
          <div>
            <label htmlFor="checkout-email" className="text-sm font-medium mb-1.5 block">Email address</label>
            <Input id="checkout-email" required type="email" autoComplete="email" maxLength={320} value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" disabled={checkout.isPending} />
            <p className="text-xs text-muted-foreground mt-1">Saved as your order contact. Automatic emails are not enabled.</p>
          </div>
          <div>
            <label htmlFor="checkout-notes" className="text-sm font-medium mb-1.5 block">Order notes (optional)</label>
            <Input id="checkout-notes" maxLength={1000} value={notes} onChange={e => setNotes(e.target.value)} disabled={checkout.isPending} />
          </div>
          <div className="flex gap-3">
            <Button type="button" variant="outline" disabled={checkout.isPending} onClick={() => { setError(""); setStep("cart"); }} className="rounded-full"><ArrowLeft className="w-4 h-4 mr-1" /> Back</Button>
            <Button type="submit" disabled={checkout.isPending || (!ready && !hasSavedAttempt)} className="flex-1 rounded-full gap-2">
              {checkout.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
              {checkout.isPending ? "Placing order…" : "Place order — pay at pickup"}
            </Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-destructive text-sm mt-5">{error}</p>}
      <div className="mt-8 p-4 border border-border rounded-xl text-sm text-muted-foreground">
        <p className="font-medium text-foreground mb-1 flex gap-2 items-center"><ShieldCheck className="w-4 h-4" /> Pay at pickup</p>
        No card details or online payment are required. Your cart is cleared only after your order is successfully saved.
      </div>
    </div>
  );
}
