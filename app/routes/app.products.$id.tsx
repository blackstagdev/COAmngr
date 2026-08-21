// Per-product / per-variant COA admin controls (REBUILD-PROMPT.md §5, §8).
// Two controls at each level: a SKU override, and a "Mark as latest" pin
// picker fetched live from the COA Database (never a raw UUID text box).
import { useMemo, useState } from "react";
import { json, type LoaderFunctionArgs, type ActionFunctionArgs } from "@remix-run/node";
import { useLoaderData, useFetcher, useSubmit, useNavigation } from "@remix-run/react";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  InlineStack,
  Text,
  TextField,
  Select,
  Button,
  Banner,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import {
  fetchProductConfig,
  saveSkuOverride,
  savePinnedId,
  type VariantConfig,
} from "../lib/coa/metafields.server";
import * as resolver from "../lib/coa/resolver";
import * as client from "../lib/coa/client.server";
import type { RawCoa } from "../lib/coa/types.server";

interface CertificateOptionsResponse {
  state: "no_sku" | "ok" | "empty" | "error";
  items: { id: string; label: string }[];
  message?: string;
}

function labelFor(coa: RawCoa): string {
  const parts: string[] = [];
  if (coa.lot_batch) parts.push(`Lot ${coa.lot_batch}`);
  if (coa.analysis_date) parts.push(coa.analysis_date);
  if (coa.lab) parts.push(coa.lab);
  return parts.length ? parts.join(" — ") : "Certificate";
}

async function loadCertificateOptions(sku: string): Promise<CertificateOptionsResponse> {
  const trimmed = sku.trim();
  if (!trimmed) return { state: "no_sku", items: [] };

  const result = await client.coasForSku(trimmed, 100);
  if (result.status !== client.STATUS_OK || !result.payload) {
    return {
      state: "error",
      items: [],
      message: client.humanise(result.reason || "error"),
    };
  }

  const items = (result.payload.coas ?? [])
    .filter((c) => c.id)
    .map((c) => ({ id: c.id, label: labelFor(c) }));
  return { state: items.length ? "ok" : "empty", items };
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const url = new URL(request.url);
  const certificatesFor = url.searchParams.get("certificatesFor");

  if (certificatesFor) {
    const sku = url.searchParams.get("sku") ?? "";
    return json(await loadCertificateOptions(sku));
  }

  const productId = `gid://shopify/Product/${params.id}`;
  const config = await fetchProductConfig(admin.graphql, productId);
  if (!config) throw new Response("Not found", { status: 404 });
  return json({ config });
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const productId = `gid://shopify/Product/${params.id}`;
  const formData = await request.formData();
  const payload = JSON.parse(String(formData.get("payload") ?? "{}")) as {
    skuOverride: string;
    pinnedId: string;
    variants: Array<{ id: string; skuOverride: string; pinnedId: string }>;
  };

  const before = await fetchProductConfig(admin.graphql, productId);
  if (!before) throw new Response("Not found", { status: 404 });

  const errors: string[] = [];
  // Bust cache for every SKU resolution could have touched, old AND new, at
  // both the product level and every variant level — forgetting only the
  // new SKU is the easy mistake (§8).
  const skusToForget = new Set<string>();

  skusToForget.add(
    resolver.skuFor({ isVariant: false, sku: before.parentSku, skuOverride: before.skuOverride, pinnedId: before.pinnedId }),
  );
  skusToForget.add(
    resolver.skuFor({ isVariant: false, sku: before.parentSku, skuOverride: payload.skuOverride, pinnedId: payload.pinnedId }),
  );

  if (payload.skuOverride !== before.skuOverride) {
    const r = await saveSkuOverride(admin.graphql, productId, payload.skuOverride ?? "");
    if (!r.ok) errors.push(...r.errors);
  }
  if (payload.pinnedId !== before.pinnedId) {
    const r = await savePinnedId(admin.graphql, productId, payload.pinnedId ?? "");
    if (!r.ok) errors.push(...r.errors);
  }

  for (const v of payload.variants ?? []) {
    const prior = before.variants.find((x) => x.id === v.id);
    if (!prior) continue;

    const parentBefore = { sku: before.parentSku, skuOverride: before.skuOverride, pinnedId: before.pinnedId };
    const parentAfter = { sku: before.parentSku, skuOverride: payload.skuOverride, pinnedId: payload.pinnedId };
    skusToForget.add(
      resolver.skuFor({ isVariant: true, sku: prior.sku, skuOverride: prior.skuOverride, pinnedId: prior.pinnedId, parent: parentBefore }),
    );
    skusToForget.add(
      resolver.skuFor({ isVariant: true, sku: prior.sku, skuOverride: v.skuOverride, pinnedId: v.pinnedId, parent: parentAfter }),
    );

    if (v.skuOverride !== prior.skuOverride) {
      const r = await saveSkuOverride(admin.graphql, v.id, v.skuOverride ?? "");
      if (!r.ok) errors.push(...r.errors);
    }
    if (v.pinnedId !== prior.pinnedId) {
      const r = await savePinnedId(admin.graphql, v.id, v.pinnedId ?? "");
      if (!r.ok) errors.push(...r.errors);
    }
  }

  for (const sku of skusToForget) {
    if (sku) client.forgetSku(sku);
  }

  return json({ ok: errors.length === 0, errors });
};

function PinPicker({
  ownerId,
  resolvedSku,
  value,
  onChange,
}: {
  ownerId: string;
  resolvedSku: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const fetcher = useFetcher<CertificateOptionsResponse>();
  const [loaded, setLoaded] = useState(false);

  const options = useMemo(() => {
    const base = [{ label: "Automatic (most recent)", value: "" }];
    if (fetcher.data?.items?.length) {
      for (const item of fetcher.data.items) base.push({ label: item.label, value: item.id });
    }
    // The saved pin may not be in the freshly-loaded list (deleted upstream,
    // or pushed past the limit window) — keep it selectable instead of
    // silently discarding the admin's choice.
    if (value && !base.some((o) => o.value === value)) {
      base.push({ label: loaded ? "Pinned certificate no longer exists" : "Pinned certificate (not loaded yet)", value });
    }
    return base;
  }, [fetcher.data, value, loaded]);

  const load = () => {
    setLoaded(true);
    fetcher.load(`?certificatesFor=${encodeURIComponent(ownerId)}&sku=${encodeURIComponent(resolvedSku)}`);
  };

  const busy = fetcher.state !== "idle";

  return (
    <BlockStack gap="150">
      <InlineStack gap="200" blockAlign="center">
        <div style={{ minWidth: 280 }}>
          {/* Disabled until a real load succeeds — the currently-saved
              value is what gets submitted either way, so a failed or
              never-attempted fetch can never silently clear a pin. */}
          <Select label="Mark as latest" labelHidden disabled={!loaded} options={options} value={value} onChange={onChange} />
        </div>
        <Button onClick={load} loading={busy} disabled={!resolvedSku}>
          {loaded ? "Reload certificates" : "Load certificates"}
        </Button>
      </InlineStack>
      {!resolvedSku && <Text as="span" tone="subdued">No SKU resolves here yet — set an override or a real SKU first.</Text>}
      {fetcher.data?.state === "error" && <Text as="span" tone="critical">{fetcher.data.message}</Text>}
      {fetcher.data?.state === "empty" && <Text as="span" tone="subdued">No certificates found for this SKU.</Text>}
    </BlockStack>
  );
}

function VariantRow({
  variant,
  parentSku,
  parentOverride,
  parentPin,
  onChange,
}: {
  variant: VariantConfig;
  parentSku: string;
  parentOverride: string;
  parentPin: string;
  onChange: (patch: Partial<VariantConfig>) => void;
}) {
  const parent = { sku: parentSku, skuOverride: parentOverride, pinnedId: parentPin };
  const input = { isVariant: true as const, sku: variant.sku, skuOverride: variant.skuOverride, pinnedId: variant.pinnedId, parent };
  const resolvedSku = resolver.skuFor(input);
  const shares = resolver.sharesSkuWithParent(input);

  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between">
          <Text variant="headingSm" as="h3">{variant.title}</Text>
          <Text as="span" tone="subdued">SKU: {variant.sku || "(none)"}</Text>
        </InlineStack>
        <TextField
          label="COA SKU override"
          value={variant.skuOverride}
          onChange={(v) => onChange({ skuOverride: v })}
          autoComplete="off"
        />
        <PinPicker ownerId={variant.id} resolvedSku={resolvedSku} value={variant.pinnedId} onChange={(v) => onChange({ pinnedId: v })} />
        {!shares && !variant.pinnedId && parentPin && (
          <Text as="p" tone="subdued">
            This variant resolves to a different SKU than the product-level pin, so it will not inherit
            it — a pinned certificate belongs to one specific SKU&apos;s set.
          </Text>
        )}
      </BlockStack>
    </Card>
  );
}

export default function ProductCoaAdmin() {
  const { config } = useLoaderData<typeof loader>() as {
    config: {
      id: string;
      title: string;
      skuOverride: string;
      pinnedId: string;
      parentSku: string;
      variants: VariantConfig[];
      variantsTruncated: boolean;
    };
  };
  const submit = useSubmit();
  const navigation = useNavigation();
  const isSaving = navigation.state === "submitting";

  const [productOverride, setProductOverride] = useState(config.skuOverride);
  const [productPin, setProductPin] = useState(config.pinnedId);
  const [variants, setVariants] = useState<VariantConfig[]>(config.variants);

  const productResolvedSku = resolver.skuFor({
    isVariant: false,
    sku: config.parentSku,
    skuOverride: productOverride,
    pinnedId: productPin,
  });

  const updateVariant = (id: string, patch: Partial<VariantConfig>) => {
    setVariants((vs) => vs.map((v) => (v.id === id ? { ...v, ...patch } : v)));
  };

  const handleSave = () => {
    const formData = new FormData();
    formData.append(
      "payload",
      JSON.stringify({
        skuOverride: productOverride,
        pinnedId: productPin,
        variants: variants.map((v) => ({ id: v.id, skuOverride: v.skuOverride, pinnedId: v.pinnedId })),
      }),
    );
    submit(formData, { method: "post" });
  };

  return (
    <Page
      title={`Certificates of Analysis — ${config.title}`}
      backAction={{ content: "Products", url: "/app/products" }}
      primaryAction={{ content: "Save", onAction: handleSave, loading: isSaving }}
    >
      <Layout>
        <Layout.Section>
          <Card>
            <BlockStack gap="400">
              <Text variant="headingMd" as="h2">Product-level</Text>
              <Text as="p" tone="subdued">
                Used when a variant has no override of its own. Shopify has no product-level SKU
                field, so this only stands in for one when the product has exactly one variant.
              </Text>
              <TextField
                label="COA SKU override"
                value={productOverride}
                onChange={setProductOverride}
                autoComplete="off"
                helpText="The SKU queried against the COA Database instead of the product's real SKU."
              />
              <PinPicker ownerId={config.id} resolvedSku={productResolvedSku} value={productPin} onChange={setProductPin} />
            </BlockStack>
          </Card>
        </Layout.Section>

        {config.variantsTruncated && (
          <Layout.Section>
            <Banner tone="warning" title="Only the first ~10,000 variants could be loaded">
              This product has more variants than this page paged through. Contact support if that's
              a problem for this product.
            </Banner>
          </Layout.Section>
        )}

        <Layout.Section>
          <BlockStack gap="400">
            <Text variant="headingMd" as="h2">Variants ({variants.length})</Text>
            {variants.map((variant) => (
              <VariantRow
                key={variant.id}
                variant={variant}
                parentSku={config.parentSku}
                parentOverride={productOverride}
                parentPin={productPin}
                onChange={(patch) => updateVariant(variant.id, patch)}
              />
            ))}
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}
