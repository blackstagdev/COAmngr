// A lean product picker — replaces the deleted app.coa-manager.tsx (the old
// metafield-badge list tied to the now-removed require_request feature).
// Its only job is search + navigate to app.products.$id.tsx, where the
// actual COA SKU override / pin controls live.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { useState } from "react";
import { useLoaderData, useNavigate, useSearchParams, Form } from "@remix-run/react";
import { Page, Card, IndexTable, TextField, Button, InlineStack, Text, EmptyState } from "@shopify/polaris";
import { authenticate } from "../shopify.server";

const PRODUCTS_QUERY = `#graphql
  query CoaProductPicker($query: String, $cursor: String) {
    products(first: 25, after: $cursor, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes { id title status featuredImage { url altText } }
    }
  }
`;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const url = new URL(request.url);
  const search = url.searchParams.get("q") ?? "";
  const cursor = url.searchParams.get("cursor") ?? null;

  const response = await admin.graphql(PRODUCTS_QUERY, {
    variables: { query: search ? `title:*${search}*` : null, cursor },
  });
  const body = await response.json();

  return json({
    products: body.data.products.nodes as Array<{ id: string; title: string; status: string }>,
    pageInfo: body.data.products.pageInfo as { hasNextPage: boolean; endCursor: string | null },
    search,
  });
};

export default function ProductsPicker() {
  const { products, pageInfo, search } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState(search);

  return (
    <Page title="Products — Certificates of Analysis">
      <Card>
        <div style={{ padding: "12px 16px" }}>
          <Form method="get">
            <TextField
              label="Search products"
              labelHidden
              name="q"
              value={query}
              onChange={setQuery}
              placeholder="Search by product title"
              autoComplete="off"
              connectedRight={<Button submit>Search</Button>}
            />
          </Form>
        </div>
        {products.length === 0 ? (
          <EmptyState heading="No products found" image="">
            <p>Try a different search.</p>
          </EmptyState>
        ) : (
          <IndexTable
            itemCount={products.length}
            headings={[{ title: "Product" }, { title: "Status" }]}
            selectable={false}
          >
            {products.map((product, index) => (
              <IndexTable.Row
                id={product.id}
                key={product.id}
                position={index}
                onClick={() => navigate(`/app/products/${product.id.split("/").pop()}`)}
              >
                <IndexTable.Cell>
                  <Text as="span" fontWeight="semibold">
                    {product.title}
                  </Text>
                </IndexTable.Cell>
                <IndexTable.Cell>{product.status}</IndexTable.Cell>
              </IndexTable.Row>
            ))}
          </IndexTable>
        )}
        {pageInfo.hasNextPage && (
          <div style={{ padding: 16 }}>
            <InlineStack align="end">
              <Button onClick={() => setSearchParams({ q: search, cursor: pageInfo.endCursor ?? "" })}>
                Next page
              </Button>
            </InlineStack>
          </div>
        )}
      </Card>
    </Page>
  );
}
