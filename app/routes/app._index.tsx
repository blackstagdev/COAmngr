// The app's home page — replaces the Shopify Remix template's demo
// ("Congrats on creating a new Shopify app 🎉" + a productCreate button).
// REBUILD-PROMPT.md §11.8: Shopify has no admin-wide notice surface outside
// the app's own pages, so a merchant whose API key gets revoked will never
// learn that unless this page tells them. This is that page.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { Page, Layout, Card, BlockStack, InlineStack, Text, Banner, Button, Badge } from "@shopify/polaris";
import { authenticate } from "../shopify.server";
// Server-only modules — imported here for the loader only. The component
// below must never import them directly, or Remix's Vite plugin refuses to
// build (it can't strip a client-imported server module, only the
// loader/action/headers exports of THIS file).
import * as client from "../lib/coa/client.server";
import { getShopLastError } from "../lib/coa/metafields.server";

const EXTENSION_UID = "ae7a2476-dfdb-3894-7da3-bdb21e6419bc97da1abf";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);

  const configured = client.isConfigured();
  const connection = configured ? await client.testConnection() : null;
  const lastError = await getShopLastError(admin.graphql);

  return json({
    shop: session.shop,
    configured,
    connection,
    connectionMessage: connection && !connection.ok ? client.humanise(connection.reason) : null,
    lastError,
    lastErrorMessage: lastError ? client.humanise(lastError.code) : null,
    displayBlockUrl: `https://${session.shop}/admin/themes/current/editor?template=product&addAppBlockId=${EXTENSION_UID}/coa-display&target=mainSection`,
    lookupBlockUrl: `https://${session.shop}/admin/themes/current/editor?template=index&addAppBlockId=${EXTENSION_UID}/coa-lookup&target=mainSection`,
  });
};

export default function Home() {
  const { configured, connection, connectionMessage, lastError, lastErrorMessage, displayBlockUrl, lookupBlockUrl } =
    useLoaderData<typeof loader>();

  return (
    <Page title="COA Manager">
      <Layout>
        <Layout.Section>
          <Card>
            <BlockStack gap="400">
              <InlineStack align="space-between">
                <Text variant="headingMd" as="h2">Connection to the COA Database</Text>
                {configured && connection?.ok && <Badge tone="success">Connected</Badge>}
                {configured && connection && !connection.ok && <Badge tone="critical">Error</Badge>}
                {!configured && <Badge tone="attention">Not configured</Badge>}
              </InlineStack>

              {!configured && (
                <Banner tone="warning" title="COA_API_BASE_URL / COA_API_KEY are not set">
                  Certificates cannot be shown on the storefront until both environment variables are
                  configured on the hosting platform (Render) and the app is redeployed.
                </Banner>
              )}

              {configured && connection?.ok && (
                <Text as="p">
                  Connected as <strong>{connection.brand.name}</strong> (brand: {connection.brand.slug}).
                  One API key resolves to exactly one brand — this is the only brand this store's
                  certificates can come from.
                </Text>
              )}

              {configured && connection && !connection.ok && (
                <Banner tone="critical" title="The COA Database is not reachable right now">
                  <p>{connectionMessage}</p>
                </Banner>
              )}

              {lastError && (
                <Banner tone="warning" title="Most recent upstream error">
                  <p>
                    {lastErrorMessage} — {new Date(lastError.time).toLocaleString()}
                  </p>
                  <p>
                    This does not necessarily reflect the current connection status above — it's the
                    last error the storefront actually hit while serving a real request, kept around
                    because a merchant who never opens this page would otherwise never learn about it.
                  </p>
                </Banner>
              )}
            </BlockStack>
          </Card>
        </Layout.Section>

        <Layout.Section>
          <Card>
            <BlockStack gap="400">
              <Text variant="headingMd" as="h2">Theme setup</Text>
              <Text as="p" tone="subdued">
                An app block must be dragged into a theme template by the merchant — there is no
                automatic placement, and a merchant on a vintage (non-Online-Store-2.0) theme cannot
                use app blocks at all. This app cannot detect whether a block is currently placed
                (it deliberately doesn't request theme-read access), so use these links to open the
                theme editor with the block ready to add.
              </Text>
              <InlineStack gap="300">
                <Button url={displayBlockUrl} target="_blank" variant="primary">
                  Add the COA Display block to the product template
                </Button>
                <Button url={lookupBlockUrl} target="_blank">
                  Add the COA Lookup block to a page
                </Button>
              </InlineStack>
            </BlockStack>
          </Card>
        </Layout.Section>

        <Layout.Section>
          <Card>
            <BlockStack gap="200">
              <Text variant="headingMd" as="h2">Manage products</Text>
              <Text as="p" tone="subdued">
                Set a COA SKU override or pin a specific certificate as "latest" per product or
                variant.
              </Text>
              <InlineStack>
                <Button url="/app/products">Go to products</Button>
              </InlineStack>
            </BlockStack>
          </Card>
        </Layout.Section>
      </Layout>
    </Page>
  );
}
