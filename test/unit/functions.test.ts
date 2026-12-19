import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bookPayment from "../../functions/book-payment";
import creditRefund from "../../functions/credit-refund";
import invoiceOrder from "../../functions/invoice-order";
import invoicePlaced from "../../functions/invoice-placed";
import invoiceShipped from "../../functions/invoice-shipped";
import ProcessDocuments from "../../functions/process-documents";
import resolveDocument from "../../functions/resolve-document";
import sweep from "../../functions/sweep";
import testConnection, { describeAccounts, describeScopes } from "../../functions/test-connection";
import type { Account, Organisation } from "../../functions/lib/xero";
import * as orders from "../fixtures/orders";
import { createMockRequest } from "../helpers/mock-request";
import { createStore } from "../helpers/store";
import { CLIENT_ID, CLIENT_SECRET, createXero } from "../helpers/xero";

const SETTINGS = {
  id: "app-record-id",
  connection: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, enabled: true },
  invoices: { status: "authorised", sales_account: "200" },
  payments: { account: "Stripe Clearing" },
};
const order = orders.simple;
const ORDER_ID = order.id;

let store: ReturnType<typeof createStore>;
let xero: ReturnType<typeof createXero>;

function request(data: Record<string, any>) {
  return createMockRequest({ data, swell: store.swell as any, appId: "xero" });
}

async function thrown(run: () => Promise<unknown>): Promise<any> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error("Expected the function to throw");
}

/** A step runner that runs each step once, like a run without failures */
const step = {
  do: vi.fn(async (_name: string, _options: unknown, work: () => Promise<unknown>) => work()),
} as any;

function workflow(data: Record<string, any>, trigger = "action", where: Record<string, any> = {}) {
  return new ProcessDocuments().run({ data, swell: store.swell, workflow: { trigger }, appId: "xero", ...where } as any, step) as Promise<any>;
}

/** Runs what the event functions started, the way the platform would */
async function runStarted() {
  const results = [];
  for (const started of store.runs.splice(0)) {
    results.push(await workflow(started.data, "function"));
  }
  return results;
}

function action(extra: Record<string, any>) {
  return { $action: { id: "x", source: "record", user_id: "user-1", ...extra } };
}

const selection = (ids: string[]) => ({ query: { $and: [{ id: { $in: ids } }] } });

beforeEach(() => {
  store = createStore({
    settings: SETTINGS,
    orders: Object.values(orders),
    payments: [{ id: "pay-1", order_id: ORDER_ID, method: "card", amount: order.grand_total, success: true, date_created: "2026-10-12T22:31:00.000Z" }],
  });
  xero = createXero();
  step.do.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

describe("the link to the order", () => {
  const STORE = { id: "shop", admin_url: "https://shop.swell.store" };

  it("is on an invoice a run creates, for the environment the run works in", async () => {
    await workflow(action({ id: "create-invoice", record_id: ORDER_ID }), "action", { store: STORE, environmentId: "test" });
    expect(xero.invoices[0].Url).toBe(`https://shop.swell.store/admin/test/orders/${ORDER_ID}`);
  });

  it("is on the invoices of selected orders, in the live environment", async () => {
    await workflow(action({ id: "invoice-selected", source: "bulk", selection: selection([ORDER_ID]) }), "action", { store: STORE, environmentId: null });
    expect(xero.invoices[0].Url).toBe(`https://shop.swell.store/admin/orders/${ORDER_ID}`);
  });

  it("is left out when the run does not name the store's dashboard", async () => {
    await workflow(action({ id: "create-invoice", record_id: ORDER_ID }));
    expect(xero.invoices).toHaveLength(1);
    expect(xero.invoices[0]).not.toHaveProperty("Url");
  });
});

describe("order.paid", () => {
  it("writes the document's record and starts a run for it, without calling Xero", async () => {
    const result = await invoiceOrder(request({ ...order, $event: { type: "order.paid" } }));
    expect(store.documents).toMatchObject([{ key: `invoice:${ORDER_ID}`, status: "pending", source: "order.paid", order_number: "1001" }]);
    expect(store.runs).toEqual([{ name: "process-documents", data: { document_id: store.documents[0].id, rebook: true } }]);
    expect(result).toMatchObject({ document: store.documents[0].id });
    expect(fetch).not.toHaveBeenCalled();

    expect(await runStarted()).toMatchObject([{ result: "created", number: "INV-0001" }]);
    expect(store.documents[0]).toMatchObject({ status: "created", xero_status: "paid" });
  });

  it("starts nothing for an order whose invoice is complete, or while the app is switched off", async () => {
    await invoiceOrder(request({ ...order }));
    await runStarted();
    expect(await invoiceOrder(request({ ...order }))).toMatchObject({ skipped: expect.any(String) });
    expect(store.runs).toHaveLength(0);

    store.setSettings({ ...SETTINGS, connection: { ...SETTINGS.connection, enabled: false } });
    await invoiceOrder(request({ ...orders.discounted }));
    expect(store.documents).toHaveLength(1);
  });

  it("records the payment of an order that was invoiced before it was paid", async () => {
    const [payment] = store.payments.splice(0);
    await workflow(action({ id: "create-invoice", record_id: ORDER_ID }));
    expect(store.documents[0]).toMatchObject({ status: "created", xero_status: "authorised", booked_amount: 0 });

    store.payments.push(payment);
    store.documents[0].locked_until = null;
    await invoiceOrder(request({ ...order }));
    expect(store.documents[0]).toMatchObject({ status: "pending", date_booked: null });
    await runStarted();
    expect(store.documents[0]).toMatchObject({ status: "created", xero_status: "paid", booked_amount: 51.75 });
    expect(xero.invoices).toHaveLength(1);
  });

  it("fails the delivery when the run cannot be started, and keeps the record", async () => {
    store.swell.workflows.create.mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { status: 429 }));
    expect((await thrown(() => invoiceOrder(request({ ...order })))).status).toBe(429);
    expect(store.documents).toHaveLength(1);

    await invoiceOrder(request({ ...order }));
    expect(store.documents).toHaveLength(1);
    expect(store.runs).toHaveLength(1);
  });
});

describe("orders invoiced unpaid", () => {
  const terms = {
    ...order,
    paid: false,
    billing: { ...order.billing, method: "net_terms" },
    $app: { wholesale_desk: { terms: true, date_due: "2026-11-12T22:30:00.000Z", po_number: "PO-4471" } },
  };
  const WITH_TERMS = { ...SETTINGS, invoices: { ...SETTINGS.invoices, unpaid_methods: ["net_terms"] } };

  beforeEach(() => {
    store.payments.length = 0;
    store.orders.set(ORDER_ID, terms);
  });

  it("invoices nothing when the order is placed, while no method is named", async () => {
    expect(await invoicePlaced(request(terms))).toMatchObject({ skipped: expect.any(String) });
    store.payments.push({ id: "pay-2", order_id: ORDER_ID, method: "net_terms", amount: 20, success: true });
    expect(await bookPayment(request(store.payments[0]))).toMatchObject({ skipped: expect.any(String) });
    expect(store.documents).toHaveLength(0);
    expect(store.runs).toHaveLength(0);
  });

  it("invoices an order placed with a named method, unpaid, with its due date and PO number", async () => {
    store.setSettings(WITH_TERMS);
    expect(await invoicePlaced(request({ ...terms, billing: { method: "card" } }))).toMatchObject({ skipped: expect.any(String) });
    expect(await invoicePlaced(request({ ...terms, paid: true }))).toMatchObject({ skipped: expect.any(String) });

    await invoicePlaced(request(terms));
    expect(store.documents).toMatchObject([{ key: `invoice:${ORDER_ID}`, source: "order.submitted" }]);
    expect(await runStarted()).toMatchObject([{ result: "created", number: "INV-0001" }]);
    // 22:30 UTC on the 12th is the 13th in Auckland
    expect(xero.invoices[0]).toMatchObject({ Reference: "1001 / PO PO-4471", DueDate: "2026-11-13", Status: "AUTHORISED" });
    expect(store.documents[0]).toMatchObject({ status: "created", xero_status: "authorised", booked_amount: 0 });
  });

  it("gives an order without a due date the organisation's sales terms, as before", async () => {
    store.setSettings(WITH_TERMS);
    const plain = { ...terms, $app: {} };
    store.orders.set(ORDER_ID, plain);
    await invoicePlaced(request(plain));
    await runStarted();
    expect(xero.invoices[0]).toMatchObject({ Reference: "1001", DueDate: "2026-11-20" });
  });

  it("records each payment as it arrives, and the rest when the order is paid, on the one invoice", async () => {
    store.setSettings(WITH_TERMS);
    await invoicePlaced(request(terms));
    await runStarted();

    store.payments.push({ id: "pay-2", order_id: ORDER_ID, method: "net_terms", amount: 20, success: true, date_created: "2026-10-20T01:00:00.000Z" });
    await bookPayment(request(store.payments[0]));
    expect(await runStarted()).toMatchObject([{ result: "created" }]);
    expect(store.documents[0]).toMatchObject({ booked_amount: 20, xero_status: "authorised" });

    store.payments.push({ id: "pay-3", order_id: ORDER_ID, method: "net_terms", amount: 31.75, success: true, date_created: "2026-10-27T01:00:00.000Z" });
    store.orders.set(ORDER_ID, { ...terms, paid: true });
    await bookPayment(request(store.payments[1]));
    await invoiceOrder(request({ ...terms, paid: true }));
    await runStarted();
    expect(store.documents[0]).toMatchObject({ booked_amount: 51.75, xero_status: "paid" });
    expect(xero.invoices).toHaveLength(1);
    expect(xero.payments.map((payment) => payment.Amount)).toEqual([20, 31.75]);
  });

  describe("terms counted from the first shipment", () => {
    const placed = { ...terms, $app: { wholesale_desk: { terms: true, net_days: 30, due_from: "shipment", po_number: "PO-4471" } } };
    const shipped = { ...placed, $app: { wholesale_desk: { ...placed.$app.wholesale_desk, date_due: "2026-12-14T10:00:00.000Z" } } };
    const shipment = { id: "ship-1", order_id: ORDER_ID, $event: { type: "shipment.created" } };

    it("leaves the order alone when placed, and invoices it with its due date when it ships", async () => {
      store.setSettings(WITH_TERMS);
      store.orders.set(ORDER_ID, placed);
      expect(await invoicePlaced(request(placed))).toMatchObject({ skipped: expect.any(String) });
      expect(store.documents).toHaveLength(0);

      store.orders.set(ORDER_ID, shipped);
      await invoiceShipped(request(shipment));
      expect(store.documents).toMatchObject([{ key: `invoice:${ORDER_ID}`, source: "shipment.created" }]);
      expect(await runStarted()).toMatchObject([{ result: "created" }]);
      expect(xero.invoices[0]).toMatchObject({ Reference: "1001 / PO PO-4471", DueDate: "2026-12-14" });

      // A later shipment changes nothing
      expect(await invoiceShipped(request({ ...shipment, id: "ship-2" }))).toMatchObject({ skipped: expect.any(String) });
      expect(store.documents).toHaveLength(1);
    });

    it("has Swell run the event again until Wholesale Desk has set the due date", async () => {
      store.setSettings(WITH_TERMS);
      store.orders.set(ORDER_ID, placed);
      expect((await thrown(() => invoiceShipped(request(shipment)))).message).toMatch(/no due date/);
      const failedAt = (ms: number) => ({ ...shipment, $event: { ...shipment.$event, delivery: { attempts: 3, date_first_failed: new Date(Date.now() - ms).toISOString() } } });
      expect((await thrown(() => invoiceShipped(request(failedAt(50 * 60 * 1000))))).message).toMatch(/no due date/);
      expect(store.documents).toHaveLength(0);

      // An hour after the first failed try: invoiced with the organisation's sales terms, so the function stops failing
      await invoiceShipped(request(failedAt(61 * 60 * 1000)));
      expect(store.documents).toMatchObject([{ key: `invoice:${ORDER_ID}` }]);
      await runStarted();
      expect(xero.invoices[0]).toMatchObject({ Reference: "1001 / PO PO-4471", DueDate: "2026-11-20" });
    });

    it("ships nothing to Xero for other orders, paid ones, draft or canceled shipments", async () => {
      store.setSettings(WITH_TERMS);
      store.orders.set(ORDER_ID, terms);
      expect(await invoiceShipped(request(shipment))).toMatchObject({ skipped: expect.any(String) });
      store.orders.set(ORDER_ID, { ...shipped, paid: true });
      expect(await invoiceShipped(request(shipment))).toMatchObject({ skipped: expect.any(String) });
      store.orders.set(ORDER_ID, { ...shipped, billing: { method: "card" } });
      expect(await invoiceShipped(request(shipment))).toMatchObject({ skipped: expect.any(String) });
      store.orders.set(ORDER_ID, shipped);
      expect(await invoiceShipped(request({ ...shipment, draft: true }))).toMatchObject({ skipped: expect.any(String) });
      expect(await invoiceShipped(request({ ...shipment, canceled: true }))).toMatchObject({ skipped: expect.any(String) });
      expect(store.documents).toHaveLength(0);
    });
  });
});

describe("payment.refund.succeeded", () => {
  it("starts a run for the credit note of an invoiced order only", async () => {
    const refund = { id: "refund-1", order_id: ORDER_ID, parent_id: "pay-1", amount: 10, method: "card", number: "100023" };
    expect(await creditRefund(request(refund))).toMatchObject({ skipped: expect.any(String) });

    await invoiceOrder(request({ ...order }));
    await runStarted();
    await creditRefund(request(refund));
    expect(await runStarted()).toMatchObject([{ result: "created", number: "CN-0001" }]);
    expect(store.documents[1]).toMatchObject({ type: "credit_note", payment_method: "card", amount: 10, status: "created", xero_status: "paid" });
  });

  it("creates nothing when credit notes are switched off", async () => {
    store.setSettings({ ...SETTINGS, invoices: { ...SETTINGS.invoices, credit_notes: false } });
    await invoiceOrder(request({ ...order }));
    await runStarted();
    expect(await creditRefund(request({ id: "refund-1", order_id: ORDER_ID, amount: 10, method: "card" }))).toMatchObject({ skipped: expect.any(String) });
  });
});

describe("the workflow", () => {
  it("fails the step while Xero is unreachable, so the run waits and repeats it", async () => {
    await invoiceOrder(request({ ...order }));
    xero.state.intercept = () => xero.json(503, { Message: "The Organisation is offline" });
    const [started] = store.runs.splice(0);
    await expect(workflow(started.data, "function")).rejects.toThrowError(/offline for maintenance/);
    expect(store.documents[0]).toMatchObject({ status: "pending", problem_code: "temporary" });
  });

  it("approves a draft from the document's page, and only then", async () => {
    store.setSettings({ ...SETTINGS, invoices: { ...SETTINGS.invoices, status: "draft" } });
    await workflow(action({ id: "create-invoice", record_id: ORDER_ID }));
    store.documents[0].locked_until = null;
    await workflow(action({ id: "refresh", record_id: store.documents[0].id }));
    expect(store.documents[0].xero_status).toBe("draft");

    store.documents[0].locked_until = null;
    await workflow(action({ id: "approve", record_id: store.documents[0].id }));
    expect(store.documents[0]).toMatchObject({ number: "INV-0001", xero_status: "paid" });
  });

  it("ignores a run that names nothing, and an id that is none", async () => {
    expect(await workflow({}, "function")).toMatchObject({ result: "ignored" });
    expect(await workflow(action({ id: "retry", record_id: "../orders" }))).toMatchObject({ result: "ignored" });
    expect(step.do).not.toHaveBeenCalled();
  });

  it("invoices the selected orders", async () => {
    const ids = [orders.simple.id, orders.discounted.id, orders.taxIncluded.id];
    const result = await workflow(action({ id: "invoice-selected", source: "bulk", selection: selection(ids) }));
    expect(result).toMatchObject({ created: 3, failed: 0 });
    expect(xero.invoices).toHaveLength(3);
  });

  it("approves the drafts of a selection and leaves the rest as it is", async () => {
    store.setSettings({ ...SETTINGS, invoices: { ...SETTINGS.invoices, status: "draft" } });
    await workflow(action({ id: "create-invoice", record_id: ORDER_ID }));
    store.documents[0].locked_until = null;
    store.documents.push({ id: "c".repeat(24), key: `invoice:${orders.discounted.id}`, type: "invoice", status: "failed", order_id: orders.discounted.id });

    const result = await workflow(action({ id: "approve-selected", source: "bulk", selection: selection(store.documents.map((doc) => doc.id)) }));
    expect(result).toMatchObject({ created: 1, failed: 0 });
    expect(store.documents[0]).toMatchObject({ xero_status: "paid" });
    expect(store.documents[1]).toMatchObject({ status: "failed" });
  });

  it("stops a bulk run when Xero refuses the connection, and retries after it is fixed", async () => {
    store.setSettings({ ...SETTINGS, connection: { ...SETTINGS.connection, client_secret: "wrong" } });
    await workflow(action({ id: "invoice-selected", source: "bulk", selection: selection([ORDER_ID, orders.discounted.id]) }));
    expect(store.documents.map((doc) => doc.status)).toEqual(["failed"]);

    store.setSettings(SETTINGS);
    store.documents[0].locked_until = null;
    const result = await workflow(action({ id: "retry-failed", source: "settings", settings: "connection" }));
    expect(result).toMatchObject({ created: 1, halted: false });
    expect(store.alerts).toHaveLength(0);
  });
});

describe("the sweep", () => {
  it("starts a run only when a document has waited without an attempt", async () => {
    expect(await sweep(request({}))).toEqual({ waiting: 0 });
    await invoiceOrder(request({ ...order }));
    store.runs.length = 0;
    expect(await sweep(request({}))).toEqual({ waiting: 0 });

    store.documents[0].date_attempted = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    expect(await sweep(request({}))).toMatchObject({ waiting: 1 });
    expect(store.runs).toEqual([{ name: "process-documents", data: { stale: true } }]);
    expect(await runStarted()).toMatchObject([{ created: 1 }]);
  });
});

describe("Test connection", () => {
  it("names the organisation, the accounts and payments, and what waits", async () => {
    store.documents.push({ id: "1", key: "k", status: "failed" });
    const result = await testConnection(request(action({ id: "test-connection", source: "field" })));
    expect(result.message).toMatch(
      /^Connected to Demo Company \(NZ\) \(NZ, NZD\)\. Invoices are created approved\. Sales go to 200 Sales\. Payments are recorded on 091 Stripe Clearing\. Orders with 0 % need a choice under Tax rates.*Zero Rated, No GST\..*1 document needs attention/,
    );
    expect(store.settings.connection.organisation).toBe("Demo Company (NZ)");
  });

  it("explains refused credentials and missing ones", async () => {
    store.setSettings({ ...SETTINGS, connection: { client_id: CLIENT_ID, client_secret: "wrong" } });
    const refused = await thrown(() => testConnection(request({})));
    expect(refused.status).toBe(400);
    expect(refused.message).toMatch(/did not accept the client ID and secret/);

    store.setSettings({ ...SETTINGS, connection: {} });
    expect((await thrown(() => testConnection(request({})))).message).toMatch(/Enter the client ID/);
  });

  it("names missing scopes", () => {
    expect(describeScopes(["accounting.contacts", "accounting.transactions", "accounting.settings"])).toBeUndefined();
    expect(describeScopes(["accounting.contacts", "accounting.invoices"])).toMatch(/lacks accounting\.payments \(for payments\), accounting\.settings\.read/);
    expect(describeScopes([])).toBeUndefined();
  });

  it("checks the accounts against Xero's", () => {
    const org = { countryCode: "US" } as Organisation;
    const accounts: Account[] = [
      { id: "1", code: "4000", name: "Sales", type: "REVENUE", class: "REVENUE", status: "ACTIVE", takesPayments: false },
      { id: "2", code: "1000", name: "Checking", type: "BANK", class: "ASSET", status: "ACTIVE", takesPayments: true },
      { id: "3", code: "2200", name: "Sales Tax Payable", type: "CURRLIAB", class: "LIABILITY", status: "ACTIVE", takesPayments: false },
    ];
    expect(describeAccounts({}, org, accounts)).toEqual([
      "Name the account for sales. Income accounts in Xero: 4000 Sales.",
      "Orders with sales tax need an account for it, under Tax rates. Liability accounts in Xero: 2200 Sales Tax Payable.",
      "Payments are not recorded: name an account under Payments. Accounts in Xero that take payments: 1000 Checking.",
    ]);
    const settings = { invoices: { sales_account: "sales" }, taxes: { sales_tax_account: "2200" }, payments: { account: "4000" } };
    expect(describeAccounts(settings, org, accounts)).toEqual([
      "Sales go to 4000 Sales.",
      "Sales tax goes on its own line, to 2200 Sales Tax Payable.",
      '"4000" does not take payments in Xero. Accounts in Xero that take payments: 1000 Checking.',
    ]);
  });
});

describe("Mark as resolved", () => {
  it("stops the app from creating the document, and keeps a number the merchant gives", async () => {
    store.documents.push({ id: "a".repeat(24), key: "k", type: "invoice", status: "failed", problem: "x" });
    store.alerts.push({ id: "1", key: "documents" });
    await resolveDocument(request({ number: " INV-77 ", ...action({ id: "resolve", record_id: "a".repeat(24) }) }));
    expect(store.documents[0]).toMatchObject({ status: "resolved", number: "INV-77" });
    expect(store.alerts).toHaveLength(0);

    expect(await workflow(action({ id: "retry", record_id: "a".repeat(24) }))).toMatchObject({ result: "exists" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves a document that is in Xero as it is", async () => {
    store.documents.push({ id: "b".repeat(24), key: "k", type: "invoice", status: "failed", xero_id: "9", number: "INV-1" });
    await resolveDocument(request(action({ id: "resolve", record_id: "b".repeat(24) })));
    expect(store.documents[0]).toMatchObject({ status: "created", xero_id: "9" });
  });
});
