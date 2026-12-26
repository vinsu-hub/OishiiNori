/**
 * Typed FastAPI client for the Oishii Nori Command Suite backend
 * (services/api-fastapi). Every call attaches the signed-in Supabase
 * session's JWT as a bearer token, matching the backend's
 * `get_current_user` dependency (app/auth.py).
 *
 * Endpoint coverage grows milestone by milestone alongside the plan at
 * C:\Users\vinsu\.claude\plans\ancient-dreaming-lighthouse.md -- this file
 * currently covers Milestone 1's smoke-test surface plus the already-known
 * shapes for products/recipes/transactions/inventory/discounts/loss-records
 * (app/schemas.py), so later milestones mostly just consume what's here.
 */
import { supabase } from '@/lib/supabaseClient';
import { enqueue, isNetworkError, registerExecutor } from '@/lib/offlineQueue';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL as string;

// Thrown by createTransaction() in place of the raw network error when a
// sale is queued locally instead of failing outright -- POSTerminal's
// handleCharge() catches this specifically to clear the cart and show a
// "queued" toast, distinct from a real rejection (e.g. insufficient stock)
// which must surface immediately, unqueued.
export class QueuedOfflineError extends Error {
  constructor() {
    super('Offline -- order queued, will sync automatically');
    this.name = 'QueuedOfflineError';
  }
}

/** The server thinks this is the same order this cashier just charged
 * (409 possible_duplicate). The POS asks, then resends with
 * confirm_duplicate and the same idempotency key. */
export class PossibleDuplicateError extends Error {
  constructor(public orderNumber: number | null, public openedAt: string | null) {
    super(`Looks like the same order as ${orderNumber != null ? `#${orderNumber}` : 'one just charged'}`);
    this.name = 'PossibleDuplicateError';
  }
}

function possibleDuplicateFrom(err: unknown): PossibleDuplicateError | null {
  if (!(err instanceof Error) || !err.message.includes(' 409 ')) return null;
  try {
    const detail = (JSON.parse(err.message.slice(err.message.indexOf('{'))) as { detail?: { code?: string; order_number?: number | null; opened_at?: string | null } }).detail;
    if (detail?.code === 'possible_duplicate') return new PossibleDuplicateError(detail.order_number ?? null, detail.opened_at ?? null);
  } catch {
    /* not JSON */
  }
  return null;
}

/**
 * Human-readable text for an error headed to a toast. A bare fetch rejection
 * ("NetworkError when attempting to fetch resource" / "Failed to fetch") means
 * the request never reached the server -- surface an action, not the browser's
 * internal phrasing, which users read as a bug in the app.
 */
export function describeError(err: unknown, fallback = 'Something went wrong'): string {
  if (isNetworkError(err)) {
    return "Couldn't reach the server. Check your connection and try again.";
  }
  return err instanceof Error ? err.message : fallback;
}

// ---------------------------------------------------------------------------
// Core request helper
// ---------------------------------------------------------------------------

/**
 * fetch() that rides out a transient connection failure. A browser fetch
 * rejects with a bare `TypeError` ("NetworkError when attempting to fetch
 * resource") when the request never reached the server -- a Vercel edge blip,
 * a deploy mid-propagation, a flaky Wi-Fi moment. Those clear on their own, so
 * retry a couple of times with a short backoff before giving up. A resolved
 * 4xx/5xx is a real answer and is returned immediately, never retried.
 *
 * Retrying is safe here: the one non-idempotent write that must never double
 * (createTransaction) tolerates it -- after the retries are exhausted the
 * original network-level TypeError is re-thrown unchanged, so that path's
 * `isNetworkError` check still fires and the sale still falls through to the
 * offline queue. The remaining POSTs are guarded server-side (e.g.
 * tables.label is unique -- a retried create that already landed comes back
 * as a plain 4xx, not a duplicate row).
 */
async function fetchWithRetry(url: string, init: RequestInit, attempts = 3): Promise<Response> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      if (!isNetworkError(err) || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  // Unreachable -- the loop either returns or throws on the last attempt.
  throw new Error('unreachable');
}

/**
 * Authenticated fetch. On a 401 the access token is refreshed once and the
 * request retried: a tablet that slept, or was switched to the RawBT app and
 * back, can come back with Chrome's auto-refresh timer paused, so the cached
 * token has quietly expired. If the refresh itself fails the session is
 * really gone -- sign out so the app returns to the login screen instead of
 * showing raw "Invalid or expired token" errors.
 */
async function authedFetch(path: string, init: RequestInit = {}, json = true): Promise<Response> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) {
    throw new Error('Not signed in');
  }
  const send = (token: string) =>
    fetchWithRetry(`${API_BASE_URL}${path}`, {
      ...init,
      headers: {
        ...(json ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${token}`,
      },
    });
  let response = await send(session.access_token);
  if (response.status === 401) {
    const { data, error } = await supabase.auth.refreshSession();
    if (error || !data.session) {
      await supabase.auth.signOut();
      throw new Error('Your sign-in expired -- please sign in again');
    }
    response = await send(data.session.access_token);
  }
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`API ${path} failed: ${response.status} ${body}`);
  }
  return response;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await authedFetch(path, init);
  if (response.status === 204) {
    return undefined as T;
  }
  return response.json() as Promise<T>;
}

async function requestMultipart<T>(path: string, formData: FormData, method = 'POST'): Promise<T> {
  // No Content-Type -- the browser sets the multipart boundary itself when
  // given a FormData body; setting it manually breaks the upload.
  const response = await authedFetch(path, { method, body: formData }, false);
  return response.json() as Promise<T>;
}

async function requestBlob(path: string): Promise<Blob> {
  const response = await authedFetch(path, {}, false);
  return response.blob();
}

export function fetchHealth(): Promise<{ status: string }> {
  return fetch(`${API_BASE_URL}/health`).then((r) => r.json());
}

// ---------------------------------------------------------------------------
// Products / recipes
// ---------------------------------------------------------------------------

export type KitchenStation = 'sushi_bar' | 'sushi_bar_oven' | 'hot_line' | 'salad_cold_bar' | 'cafe_bar';
export type ProductAvailability = 'available' | 'low_stock' | 'unavailable';
export type Department = 'kitchen' | 'cafe';
export type UserRole = 'employee' | 'manager' | 'executive' | 'stocker' | 'rider' | 'kitchen';

export interface ApiProductSize {
  id: string;
  product_id: string;
  size_label: string;
  price: number;
  scale_factor: number;
  sort_order: number;
  availability: ProductAvailability;
  total_pieces: number | null;
  deposit_amount: number;
}

export interface ApiProduct {
  id: string;
  name: string;
  category: string;
  station: KitchenStation;
  department: Department;
  is_bundle: boolean;
  active: boolean;
  needs_station_review: boolean;
  takeout_bowl_eligible: boolean;
  image_path: string | null;
  sizes: ApiProductSize[];
}

export function fetchProducts(activeOnly = true, department?: Department): Promise<ApiProduct[]> {
  const params = new URLSearchParams({ active_only: String(activeOnly) });
  if (department) params.set('department', department);
  return request(`/products?${params.toString()}`);
}

export interface SushiBoatDeposit {
  id: string;
  // Online orders set the digital_order pair; boats charged on the POS
  // (takeout/delivery) set the transaction pair instead.
  source: 'online' | 'pos';
  digital_order_id: string | null;
  digital_order_item_id: string | null;
  transaction_id: string | null;
  transaction_item_id: string | null;
  product_size_id: string;
  unit_number: number;
  amount: number;
  created_at: string;
  /** null = recorded before 2026-12-20: taken as paid like its order. */
  deposit_method?: string | null;
  collected_at: string | null;
  collected_by: string | null;
  collected_by_name: string | null;
  handoff_at: string | null;
  handed_by: string | null;
  handed_by_name: string | null;
  return_due_at: string | null;
  returned_at: string | null;
  returned_by: string | null;
  returned_by_name: string | null;
  deduction_amount: number;
  refund_amount: number;
  refund_method: string | null;
  refund_reference: string | null;
  notes: string | null;
  order: { order_number: number; order_channel: string; status: string; payment_method: string; scheduled_for: string | null; created_at: string };
  delivery: { customer_name: string; customer_phone: string; address: string | null; barangay: string | null } | null;
  product_name: string;
  size_label: string;
}

export function fetchSushiBoatDeposits(): Promise<SushiBoatDeposit[]> {
  return request('/sushi-boat-deposits');
}

export type BoatDepositMethod = 'Cash' | 'GCash' | 'Maya' | 'Bank transfer' | 'Card' | 'Other';

/** received_on: the PH day it was received (YYYY-MM-DD), when that wasn't today. */
export function collectSushiBoatDeposit(id: string, body: { method: BoatDepositMethod; received_on?: string }): Promise<SushiBoatDeposit> {
  return request(`/sushi-boat-deposits/${id}/collect`, { method: 'POST', body: JSON.stringify(body) });
}

export function handoffSushiBoatDeposit(id: string): Promise<SushiBoatDeposit> {
  return request(`/sushi-boat-deposits/${id}/handoff`, { method: 'POST' });
}

export function returnSushiBoatDeposit(id: string, body: { deduction_amount: number; refund_method: string; refund_reference?: string; notes?: string }): Promise<SushiBoatDeposit> {
  return request(`/sushi-boat-deposits/${id}/return`, { method: 'POST', body: JSON.stringify(body) });
}

export interface ApiRecipeItem {
  id: string;
  product_size_id: string;
  ingredient_id: string;
  ingredient_name: string;
  qty_per_serving: number;
  unit: string;
  prep_notes: string | null;
  needs_review: boolean;
}

export interface RecipeCoverageSize {
  id: string;
  size_label: string;
  price: number;
  recipe_lines: number;
  consumption_rules: number;
  /** Cost of one serving from the ingredients that have a unit cost; null with no recipe. */
  cost: number | null;
  /** Ingredients in this recipe with no unit cost yet. */
  missing_cost: string[];
  /** The recipe: how much of each ingredient one serving uses. */
  lines?: { ingredient_id: string; qty_per_serving: number }[];
}

/** One row of an ingredient's price history (migration 0085). */
export interface IngredientCostEntry {
  unit_cost: number;
  previous_unit_cost: number | null;
  price_paid: number | null;
  qty: number | null;
  unit_name: string | null;
  /** Base units in one unit_name. */
  base_qty: number | null;
  source: 'manual' | 'delivery' | 'import' | string;
  note: string | null;
  changed_by_name: string | null;
  created_at: string;
}

export function fetchIngredientCostHistory(id: string): Promise<IngredientCostEntry[]> {
  return request(`/inventory/${id}/cost-history`);
}

export interface RecipeCoverageProduct {
  id: string;
  name: string;
  category: string;
  is_bundle: boolean;
  sizes: RecipeCoverageSize[];
}

export interface RecipeCoverageIngredient {
  id: string;
  name: string;
  category: string | null;
  base_unit: string;
  unit_cost: number | null;
  used_in: number;
  used_in_examples: string[];
  /** Newest price-history row; null/absent before migration 0085. */
  last_purchase?: IngredientCostEntry | null;
  /** Set when this ingredient is made in batches (a prep base, migration 0086). */
  prep_yield?: number | null;
  /** Same rule as Stock Alerts; not_counted = not counted since the stock reset. */
  stock_status?: 'ok' | 'low' | 'not_counted';
}

// --- Prep bases: ingredients made in batches (migration 0086) ---

export interface PrepComponent {
  ingredient_id: string;
  name: string;
  base_unit: string;
  /** In the component's base unit. */
  qty: number;
  /** What it was typed in (kg, pack...), display only. */
  unit: string | null;
  unit_cost: number | null;
  line_cost: number | null;
}

export interface PrepBase {
  ingredient_id: string;
  name: string;
  category: string | null;
  base_unit: string;
  /** How much one batch makes, in base_unit. */
  prep_yield: number | null;
  unit_cost: number | null;
  current_stock: number;
  /** 'batch': staff press Made a batch, a sale takes the base. 'auto': a sale takes the components. */
  deduct_mode?: 'batch' | 'auto';
  components: PrepComponent[];
  batch_cost: number;
  /** batch_cost / prep_yield; null while a component has no cost. */
  cost_per_unit: number | null;
  missing_cost: string[];
}

export interface SavePrepBaseRequest {
  prep_yield: number;
  components: { ingredient_id: string; qty: number; unit?: string | null }[];
}

export function fetchPrepBases(): Promise<PrepBase[]> {
  return request('/prep-bases');
}

export function savePrepBase(ingredientId: string, body: SavePrepBaseRequest): Promise<PrepBase> {
  return request(`/prep-bases/${ingredientId}`, { method: 'PUT', body: JSON.stringify(body) });
}

export function removePrepBase(ingredientId: string): Promise<void> {
  return request(`/prep-bases/${ingredientId}`, { method: 'DELETE' });
}

export interface ChainNode {
  ingredient_id: string;
  name: string;
  base_unit: string;
  current_stock: number;
  /** made_from: how much one batch of the parent takes. goes_into: how much one batch of this node takes of the child. */
  qty: number;
  prep_yield: number | null;
  deduct_mode: 'batch' | 'auto';
  children: ChainNode[];
}

export interface ItemOverview {
  id: string;
  name: string;
  base_unit: string;
  category: string | null;
  station: string | null;
  sheet_section: string | null;
  current_stock: number;
  reorder_threshold: number;
  /** Executives only. */
  unit_cost: number | null;
  prep_yield: number | null;
  deduct_mode: 'batch' | 'auto';
  sizes: { id: string; name: string; base_qty: number }[];
  made_from: ChainNode[];
  goes_into: ChainNode[];
  recipes: { product_name: string; size_label: string; qty_per_serving: number; unit: string | null }[];
  /** Last 14 PH days, oldest first. */
  usage: { date: string; used: number }[];
  avg_daily_use: number | null;
  days_left: number | null;
  batches_possible: number | null;
  movements: { type: string; quantity: number; signed_qty: number | null; reason: string | null; created_at: string; by: string | null }[];
  batches: { batches: number; yield_qty: number; source: 'manual' | 'eod'; note: string | null; created_at: string; by: string | null }[];
  edits: { field: string; before: unknown; after: unknown; created_at: string; by: string | null }[];
}

export function fetchItemOverview(ingredientId: string): Promise<ItemOverview> {
  return request(`/inventory/${ingredientId}/overview`);
}

export interface Suggestion {
  key: string;
  kind: 'yield' | 'usage' | 'mode';
  ingredient_id: string;
  title: string;
  detail: string;
  /** What Accept changes; null = for a person to check. */
  action: { prep_yield?: number; deduct_mode?: 'auto' | 'batch' } | null;
}

export interface PrepList {
  for_date: string;
  items: { ingredient_id: string; name: string; unit: string; expected_use: number; in_stock: number; batches: number; makes: number }[];
  pull: { ingredient_id: string; name: string; unit: string; qty: number; in_stock: number }[];
}

export interface SuggestionsResponse {
  suggestions: Suggestion[];
  prep_list: PrepList | null;
}

export function fetchSuggestions(): Promise<SuggestionsResponse> {
  return request('/suggestions');
}

export function acceptSuggestion(key: string): Promise<SuggestionsResponse> {
  return request('/suggestions/accept', { method: 'POST', body: JSON.stringify({ key }) });
}

export function dismissSuggestion(key: string): Promise<void> {
  return request('/suggestions/dismiss', { method: 'POST', body: JSON.stringify({ key }) });
}

export function setPrepBaseMode(ingredientId: string, deduct_mode: 'batch' | 'auto'): Promise<PrepBase> {
  return request(`/prep-bases/${ingredientId}/mode`, { method: 'PATCH', body: JSON.stringify({ deduct_mode }) });
}

export function makePrepBatch(ingredientId: string, batches: number, note?: string): Promise<{ base: PrepBase; added: number; deducted: PrepComponent[] }> {
  return request(`/prep-bases/${ingredientId}/make`, { method: 'POST', body: JSON.stringify({ batches, note }) });
}

export function fetchRecipeCoverage(): Promise<{ products: RecipeCoverageProduct[]; ingredients: RecipeCoverageIngredient[] }> {
  return request('/recipes/coverage');
}

export function fetchRecipe(productSizeId: string): Promise<ApiRecipeItem[]> {
  return request(`/product-sizes/${productSizeId}/recipe`);
}

// --- Menu Editing (executive-only product/size/recipe CRUD + image upload) ---

export interface CreateProductSizeInput {
  size_label: string;
  price: number;
  scale_factor?: number;
  sort_order?: number;
  /** Platters and boats only: pieces the kitchen logs per order. */
  total_pieces?: number;
}

export interface CreateProductRequest {
  name: string;
  category: string;
  station: KitchenStation;
  department: Department;
  sizes: CreateProductSizeInput[];
}

export function createProduct(body: CreateProductRequest): Promise<ApiProduct> {
  return request('/products', { method: 'POST', body: JSON.stringify(body) });
}

export function updateProduct(
  id: string,
  body: Partial<{
    name: string;
    category: string;
    station: KitchenStation;
    department: Department;
    active: boolean;
  }>
): Promise<ApiProduct> {
  return request(`/products/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function createProductSize(productId: string, body: CreateProductSizeInput): Promise<ApiProductSize> {
  return request(`/products/${productId}/sizes`, { method: 'POST', body: JSON.stringify(body) });
}

export function updateProductSize(
  sizeId: string,
  body: Partial<{ size_label: string; price: number; scale_factor: number; sort_order: number; total_pieces: number }>
): Promise<ApiProductSize> {
  return request(`/product-sizes/${sizeId}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteProductSize(sizeId: string): Promise<{ deleted: boolean }> {
  return request(`/product-sizes/${sizeId}`, { method: 'DELETE' });
}

export interface CreateRecipeItemInput {
  ingredient_id: string;
  qty_per_serving: number;
  unit: string;
  prep_notes?: string | null;
}

export function createRecipeItem(sizeId: string, body: CreateRecipeItemInput): Promise<ApiRecipeItem> {
  return request(`/product-sizes/${sizeId}/recipe-items`, { method: 'POST', body: JSON.stringify(body) });
}

export function updateRecipeItem(
  itemId: string,
  body: Partial<{ ingredient_id: string; qty_per_serving: number; unit: string; prep_notes: string | null }>
): Promise<ApiRecipeItem> {
  return request(`/recipe-items/${itemId}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteRecipeItem(itemId: string): Promise<{ deleted: boolean }> {
  return request(`/recipe-items/${itemId}`, { method: 'DELETE' });
}

export function uploadProductImage(productId: string, file: File): Promise<ApiProduct> {
  const formData = new FormData();
  formData.append('file', file);
  return requestMultipart(`/products/${productId}/image`, formData);
}

// ---------------------------------------------------------------------------
// Discounts
// ---------------------------------------------------------------------------

export interface ApiDiscountType {
  id: string;
  name: string;
  percentage: number;
  vat_exempt: boolean;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export function fetchDiscountTypes(activeOnly = false): Promise<ApiDiscountType[]> {
  return request(`/discount-types?active_only=${activeOnly}`);
}

export function createDiscountType(body: { name: string; percentage: number; vat_exempt?: boolean }): Promise<ApiDiscountType> {
  return request('/discount-types', { method: 'POST', body: JSON.stringify(body) });
}

export function updateDiscountType(
  id: string,
  body: Partial<{ name: string; percentage: number; vat_exempt: boolean; active: boolean }>
): Promise<ApiDiscountType> {
  return request(`/discount-types/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

// menu_addons is the same shared price list the digital customer-menu app
// reads via this identical public endpoint (see digital_menu.py) -- POS
// Terminal reuses it rather than duplicating the addon catalog.
export function fetchAddons(): Promise<ApiMenuAddon[]> {
  return request('/public/addons');
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

export type KitchenStatus = 'queued' | 'preparing' | 'ready' | 'completed';
export type TransactionStatus = 'open' | 'closed' | 'voided';
export type OrderType = 'dine_in' | 'takeout' | 'delivery';
export type OrderSource = 'pos' | 'online' | 'grab' | 'qr';
// Distinct from any digital-order payment-method type -- POS supports one
// more value (card).
export type TransactionPaymentMethod = 'cash' | 'gcash' | 'card' | 'bdo' | 'maya' | 'grab';
export type TransactionCardType = 'debit' | 'credit';

export interface ApiMenuAddon {
  id: string;
  name: string;
  price: number;
  active: boolean;
}

export interface CreateTransactionItemAddon {
  addon_id: string;
  quantity: number;
}

export interface CreateTransactionItem {
  product_size_id: string;
  quantity: number;
  held_ingredients?: string[];
  addons?: CreateTransactionItemAddon[];
  discount_type_id?: string | null;
}

export interface CreateTransactionRequest {
  employee_id: string;
  items: CreateTransactionItem[];
  discount_type_id?: string | null;
  is_owner_request?: boolean;
  owner_request_employee_number?: string | null;
  owner_request_pin?: string | null;
  owner_request_note?: string | null;
  order_type?: OrderType | null;
  order_source?: OrderSource;
  delivery_fee?: number | null;
  table_number?: number | null;
  guest_count?: number | null;
  payment_method?: TransactionPaymentMethod | null;
  card_type?: TransactionCardType | null;
  /** Split payment: the cash, when the rest was paid by payment_method. */
  cash_part?: number | null;
  force_vat_exempt?: boolean;
  reservation_override_id?: string;
  reservation_id?: string;
  // Add Order: this sale is additional items for an already-completed
  // transaction, rung up as its own charge/kitchen ticket.
  related_transaction_id?: string;
  // Required when order_type === 'delivery' -- same customer/address/
  // barangay fields the digital-menu delivery flow already captures.
  delivery?: {
    customer_name: string;
    customer_phone: string;
    address: string;
    landmark?: string | null;
    barangay: string;
  } | null;
  /** Deferred delivery payment; recorded unpaid until collected. */
  pay_on_delivery?: boolean;
  pay_on_pickup?: boolean;
  scheduled_for?: string | null;
  pickup_customer_name?: string | null;
  pickup_customer_phone?: string | null;
  // Set once per submission attempt and resent on every retry/replay of
  // that attempt -- lets the backend recognize and no-op a duplicate if a
  // request actually succeeded but its response was lost. See createTransaction().
  idempotency_key?: string;
  // "Charge anyway" after a PossibleDuplicateError.
  confirm_duplicate?: boolean;
}

export interface ApiTransactionItemAddon {
  id: string;
  transaction_item_id: string;
  addon_id: string;
  addon_name: string | null;
  quantity: number;
  unit_price: number;
}

export interface ApiTransactionItem {
  id: string;
  transaction_id: string;
  product_size_id: string;
  quantity: number;
  unit_price: number;
  discount_type_id?: string | null;
  discount_name?: string | null;
  discount_percentage?: number | null;
  discount_vat_exempt?: boolean;
  discount_amount?: number;
  held_ingredients: string[];
  bundle_fulfilled: boolean;
  bundle_deduction_status?: 'applied' | 'pending_recipe' | null;
  /** Taken at sale with the platter's standard mix; the kitchen hasn't confirmed it. */
  bundle_auto_mix?: boolean;
  bundle_lines?: BundleFulfillmentLine[] | null;
  addons: ApiTransactionItemAddon[];
}

export interface ApiTransaction {
  id: string;
  order_number: number | null;
  employee_id: string;
  status: TransactionStatus;
  opened_at: string;
  closed_at: string | null;
  total_amount: number;
  discount_type_id: string | null;
  discount_amount: number;
  tax_amount: number;
  is_owner_request: boolean;
  /** Sent from Hanged Orders (Kitchen Display's planned group). */
  is_hanged?: boolean;
  /** Came from a scheduled online order. */
  is_scheduled?: boolean;
  owner_request_by: string | null;
  owner_request_note: string | null;
  voided_by: string | null;
  voided_at: string | null;
  void_reason: string | null;
  kitchen_status: KitchenStatus;
  kitchen_status_updated_at: string | null;
  order_type: OrderType | null;
  order_source: OrderSource;
  table_number: number | null;
  guest_count: number | null;
  payment_method: TransactionPaymentMethod | null;
  card_type: TransactionCardType | null;
  cash_part?: number | null;
  force_vat_exempt: boolean;
  related_transaction_id: string | null;
  /** 'unpaid' = deferred pickup or delivery payment not yet collected. */
  payment_status?: 'paid' | 'unpaid';
  paid_at?: string | null;
  scheduled_for: string | null;
  pickup_customer_name: string | null;
  pickup_customer_phone: string | null;
  advance_schedule_revision: number;
  kitchen_reprint_requested_at?: string | null;
  /** What a cashier changed on an online order, for the kitchen. */
  kitchen_change_note?: string | null;
  advance_schedule_updated_at: string | null;
  advance_schedule_updated_by: string | null;
  items: ApiTransactionItem[];
  delivery: ApiDeliveryDetail | null;
}

export interface ApiPosHangedOrder {
  id: string;
  employee_id: string;
  payload: CreateTransactionRequest;
  status: 'draft' | 'processing' | 'submitted';
  transaction_id: string | null;
  created_at: string;
  updated_at: string;
  /** The sale created when the order was sent to the kitchen. */
  transaction?: ApiTransaction | null;
}

export function fetchPosHangedOrders(): Promise<ApiPosHangedOrder[]> {
  return request('/pos/hanged-orders');
}

export function createPosHangedOrder(payload: CreateTransactionRequest): Promise<ApiPosHangedOrder> {
  return request('/pos/hanged-orders', { method: 'POST', body: JSON.stringify({ payload }) });
}

export function updatePosHangedOrder(id: string, payload: CreateTransactionRequest): Promise<ApiPosHangedOrder> {
  return request(`/pos/hanged-orders/${id}`, { method: 'PATCH', body: JSON.stringify({ payload }) });
}

export function sendPosHangedOrderToKitchen(id: string): Promise<ApiTransaction> {
  return request(`/pos/hanged-orders/${id}/send-to-kitchen`, { method: 'POST' });
}

/** Record payment, mark delivered, and close a sent hanged order. */
export function completePosHangedOrder(id: string, paymentMethod: TransactionPaymentMethod, cardType?: TransactionCardType | null, cashPart?: number | null): Promise<ApiPosHangedOrder> {
  return request(`/pos/hanged-orders/${id}/complete`, {
    method: 'POST',
    body: JSON.stringify({ payment_method: paymentMethod, card_type: cardType ?? null, cash_part: cashPart ?? null }),
  });
}

function _createTransactionRequest(body: CreateTransactionRequest): Promise<ApiTransaction> {
  return request('/transactions', { method: 'POST', body: JSON.stringify(body) });
}

registerExecutor((payload) => _createTransactionRequest(payload as unknown as CreateTransactionRequest));

export async function createTransaction(body: CreateTransactionRequest, options?: { queueOffline?: boolean }): Promise<ApiTransaction> {
  // Generated once per submission attempt and reused for every retry of
  // that same attempt -- fetchWithRetry's in-request retries and, if it
  // still fails, the offline-queue replay of this same `body` all resend
  // the same key, so a request that actually succeeded server-role but lost
  // its response never creates a second transaction (see app/idempotency.py
  // on the backend).
  // The POS passes its own key, kept with the saved cart, so a refresh in
  // the middle of a charge doesn't create a second order either.
  const withKey: CreateTransactionRequest = { ...body, idempotency_key: body.idempotency_key ?? crypto.randomUUID() };
  try {
    return await _createTransactionRequest(withKey);
  } catch (err) {
    if (isNetworkError(err) && options?.queueOffline !== false) {
      enqueue(withKey as unknown as Record<string, unknown>);
      throw new QueuedOfflineError();
    }
    throw possibleDuplicateFrom(err) ?? err;
  }
}

/** `activeSince` (YYYY-MM-DD, PH) returns only orders still in the kitchen
 * or unpaid, plus everything opened on or after that date. */
export function fetchTransactions(params?: { date?: string; status?: TransactionStatus; activeSince?: string }): Promise<ApiTransaction[]> {
  const qs = new URLSearchParams();
  if (params?.date) qs.set('date', params.date);
  if (params?.status) qs.set('status', params.status);
  if (params?.activeSince) qs.set('active_since', params.activeSince);
  const query = qs.toString();
  return request(`/transactions${query ? `?${query}` : ''}`);
}

export interface OrderHistoryLine {
  name: string;
  quantity: number;
  unit_price: number;
  held_ingredients: string[];
  discount_amount: number;
  discount_name: string | null;
  discount_percentage: number | null;
  addons: { name: string; quantity: number; unit_price: number }[];
}

export interface OrderHistoryEntry {
  id: string;
  transaction_id: string | null;
  digital_order_id: string | null;
  order_number: number | null;
  placed_at: string;
  /** When it counts as a sale: an advance order's pickup time, otherwise placed_at. */
  sales_at: string;
  rejected_reason: string | null;
  period: 'overnight' | 'morning' | 'afternoon' | 'evening';
  labels: string[];
  status: string;
  approval_status: string | null;
  kitchen_status: string | null;
  payment_status: 'paid' | 'unpaid' | 'unrecorded';
  payment_method: string | null;
  paid_at: string | null;
  scheduled_for: string | null;
  closed_at: string | null;
  voided_at: string | null;
  delivered_at: string | null;
  rider_payout: number | null;
  rider_id: string | null;
  cashier_name: string | null;
  table_number: number | null;
  guest_count: number | null;
  customer_name: string | null;
  customer_phone: string | null;
  address: string | null;
  landmark: string | null;
  barangay: string | null;
  customer_note: string | null;
  payment_proof_submitted: boolean;
  payment_proof_url: string | null;
  owner_request_note: string | null;
  related_transaction_id: string | null;
  void_reason: string | null;
  refund_status: string | null;
  refund_reason: string | null;
  cash_refund_paid: number;
  changes?: ApiOnlineOrderChange[];
  lines: OrderHistoryLine[];
  order_addons: { name: string; quantity: number; unit_price: number }[];
  subtotal: number;
  discount: { name: string; percentage: number | null; amount: number; scope: 'one_unit' | 'order'; item_name: string | null } | null;
  delivery_fee: number;
  tax_amount: number;
  total_due: number;
  recorded_paid: number;
  outstanding: number;
}

export function fetchOrderHistory(date: string, businessDay = false): Promise<OrderHistoryEntry[]> {
  return request(`/order-history?date=${encodeURIComponent(date)}${businessDay ? '&business_day=true' : ''}`);
}

export function fetchAdvanceOrders(orderType: 'takeout' | 'delivery', dateFrom: string, dateBefore: string): Promise<ApiTransaction[]> {
  const params = new URLSearchParams({ order_type: orderType, date_from: dateFrom, date_before: dateBefore });
  return request(`/transactions/advance-orders?${params}`);
}

export function rescheduleAdvanceOrder(id: string, scheduledFor: string, expectedRevision: number): Promise<ApiTransaction> {
  return request(`/transactions/${id}/advance-schedule`, {
    method: 'PATCH', body: JSON.stringify({ scheduled_for: scheduledFor, expected_revision: expectedRevision }),
  });
}

export function updateAdvanceOrderItems(
  id: string, items: CreateTransactionItem[], expectedRevision: number, override?: AdvanceOverrideAuth,
): Promise<ApiTransaction> {
  return request(`/transactions/${id}/advance-items`, {
    method: 'PUT', body: JSON.stringify({ items, expected_revision: expectedRevision, ...override }),
  });
}

/** CEO override on Advance Orders: the executive's own override key + a reason. */
export interface AdvanceOverrideAuth {
  override_key: string;
  reason: string;
}

export function overrideCompleteAdvance(
  id: string, body: AdvanceOverrideAuth & { payment_method?: TransactionPaymentMethod; card_type?: TransactionCardType | null; cash_part?: number | null },
): Promise<ApiTransaction> {
  return request(`/transactions/${id}/advance-override/complete`, { method: 'POST', body: JSON.stringify(body) });
}

export function overrideVoidAdvance(id: string, body: AdvanceOverrideAuth): Promise<ApiTransaction> {
  return request(`/transactions/${id}/advance-override/void`, { method: 'POST', body: JSON.stringify(body) });
}

export function overrideEraseAdvance(id: string, body: AdvanceOverrideAuth): Promise<{ id: string; erased: boolean }> {
  return request(`/transactions/${id}/advance-override/erase`, { method: 'POST', body: JSON.stringify(body) });
}

export function overrideRescheduleAdvance(
  id: string, body: AdvanceOverrideAuth & { scheduled_for: string; expected_revision: number },
): Promise<ApiTransaction> {
  return request(`/transactions/${id}/advance-override/schedule`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function overrideAdvanceCustomer(
  id: string,
  body: AdvanceOverrideAuth & { name: string; phone: string; address?: string | null; barangay?: string | null; landmark?: string | null },
): Promise<ApiTransaction> {
  return request(`/transactions/${id}/advance-override/customer`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function fetchTransaction(id: string): Promise<ApiTransaction> {
  return request(`/transactions/${id}`);
}

export function closeTransaction(id: string): Promise<ApiTransaction> {
  return request(`/transactions/${id}/close`, { method: 'POST' });
}

/** Close every open dine-in order on the table from today; their kitchen tickets move to Completed. */
export function releaseTable(posTableNumber: number): Promise<{ released: number; order_numbers: (number | null)[] }> {
  return request(`/tables/${posTableNumber}/release`, { method: 'POST' });
}

/** Record payment for a deferred pickup or delivery order. */
export function settleTransactionPayment(id: string, paymentMethod: TransactionPaymentMethod = 'cash', cardType?: TransactionCardType | null, cashPart?: number | null): Promise<ApiTransaction> {
  return request(`/transactions/${id}/settle-payment`, {
    method: 'POST',
    body: JSON.stringify({ payment_method: paymentMethod, card_type: cardType ?? null, cash_part: cashPart ?? null }),
  });
}

export function updateRiderPayout(transactionId: string, riderPayout: number): Promise<ApiDeliveryDetail> {
  return request(`/transactions/${transactionId}/rider-payout`, {
    method: 'PATCH', body: JSON.stringify({ rider_payout: riderPayout }),
  });
}

export function voidTransaction(id: string, reason: string): Promise<ApiTransaction> {
  return request(`/transactions/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) });
}

/** Online Orders' "Print kitchen ticket": the kitchen tablet prints a REPRINT copy on its next poll. */
export function requestKitchenReprint(id: string): Promise<{ id: string; kitchen_reprint_requested_at: string }> {
  return request(`/transactions/${id}/kitchen-reprint`, { method: 'POST' });
}

export function updateKitchenStatus(id: string, kitchen_status: KitchenStatus): Promise<ApiTransaction> {
  return request(`/transactions/${id}/kitchen-status`, {
    method: 'PATCH',
    body: JSON.stringify({ kitchen_status }),
  });
}

export function fulfillTransaction(id: string): Promise<ApiTransaction> {
  return request(`/transactions/${id}/fulfill`, { method: 'POST' });
}

export interface BundleFulfillmentLine {
  maki_roll_product_id: string;
  quantity: number;
}

export interface BundleRecipeSource {
  product_size_id: string;
  pieces_per_serving: number;
}

export function fetchBundleRecipe(productId: string): Promise<BundleRecipeSource | null> {
  return request(`/products/${productId}/bundle-recipe`);
}

export function saveBundleRecipe(productId: string, source: BundleRecipeSource): Promise<BundleRecipeSource> {
  return request(`/products/${productId}/bundle-recipe`, { method: 'PUT', body: JSON.stringify(source) });
}

export interface ApiBundleFulfillmentResult {
  transaction_item_id: string;
  total_pieces: number;
  lines: BundleFulfillmentLine[];
  ingredients_deducted: { ingredient_id: string; ingredient_name: string; quantity: number; unit: string }[];
  stock_deduction_status: 'applied' | 'pending_recipe';
}

export function submitBundleFulfillment(
  transactionId: string,
  itemId: string,
  lines: BundleFulfillmentLine[],
  replace = false,
): Promise<ApiBundleFulfillmentResult> {
  return request(`/transactions/${transactionId}/items/${itemId}/bundle-fulfillment`, {
    method: 'POST',
    body: JSON.stringify({ lines, allow_pending_recipe: true, replace }),
  });
}

export interface PendingBundleDeduction {
  transaction_item_id: string;
  transaction_id: string;
  order_number: number | null;
  product_name: string;
  reason: string;
  created_at: string;
  /** Rolls whose recipe still blocks it right now. */
  blocking_rolls?: string[];
}

export function fetchPendingBundleDeductions(): Promise<PendingBundleDeduction[]> {
  return request('/bundle-deductions/pending');
}

/** Close platter orders that never took stock, without taking it now. */
export function closePendingBundleDeductions(ids: string[], note?: string): Promise<{ closed: number }> {
  return request('/bundle-deductions/pending/close', {
    method: 'POST',
    body: JSON.stringify({ transaction_item_ids: ids, note: note ?? null }),
  });
}

export interface PlatterMixLine {
  roll_product_id: string;
  pieces: number;
}

export interface PlatterMix {
  product_size_id: string;
  platter_name: string;
  size_label: string;
  total_pieces: number;
  lines: PlatterMixLine[];
  allowed_rolls: { id: string; name: string }[];
}

/** Every platter with its standard mix (empty = the kitchen logs rolls). */
export function fetchPlatterMixes(): Promise<PlatterMix[]> {
  return request('/platter-mixes');
}

export function savePlatterMix(sizeId: string, lines: PlatterMixLine[]): Promise<PlatterMix> {
  return request(`/product-sizes/${sizeId}/platter-mix`, { method: 'PUT', body: JSON.stringify({ lines }) });
}

export function publishBundleRecipe(sizeId: string, items: {
  ingredient_id: string; qty_per_serving: number; unit: string; prep_notes: string | null;
}[]): Promise<{
  recipe_items: ApiRecipeItem[];
  reconciled_batches: number;
  still_pending_batches: number;
  reconciliation_error: string | null;
}> {
  return request(`/product-sizes/${sizeId}/bundle-recipe-publish`, {
    method: 'PUT', body: JSON.stringify({ items }),
  });
}

// ---------------------------------------------------------------------------
// Digital menu (QR table ordering) -- staff-facing approval endpoints
// ---------------------------------------------------------------------------

export type DigitalOrderStatus = 'pending' | 'approved' | 'rejected';
// Was a fixed 'gcash' | 'cash' union -- the online payment method set is
// now admin-manageable (see ApiOnlinePaymentMethod), so this is "cash" or
// whatever method name the customer picked.
export type PaymentMethod = string;

export interface ApiDigitalOrderItem {
  id: string;
  digital_order_id: string;
  product_size_id: string;
  quantity: number;
  unit_price: number;
  held_ingredients: string[];
  /** The free first-online-order-of-the-day item (migration 0078). */
  is_promo?: boolean;
}

export interface ApiDigitalOrderAddon {
  id: string;
  digital_order_id: string;
  addon_id: string;
  addon_name: string | null;
  quantity: number;
  unit_price: number;
}

// WS-7 (Phase 6): a digital order is no longer only a QR table order --
// order_channel distinguishes the per-table QR flow from the general
// delivery/pickup link, table_number is null for the latter two, and
// `delivery` carries the extra fulfillment fields (name/phone/address/
// barangay/fee/rider) only present for order_channel !== 'dine_in_qr'.
export type DigitalOrderChannel = 'dine_in_qr' | 'delivery' | 'pickup';

export interface ApiDeliveryDetail {
  customer_name: string;
  customer_phone: string;
  address: string | null;
  landmark: string | null;
  barangay: string | null;
  delivery_fee: number | null;
  rider_payout?: number | null;
  maps_pin_url: string | null;
  rider_id: string | null;
  rider_name: string | null;
  delivered_at: string | null;
}

export interface ApiDigitalOrder {
  id: string;
  order_number: number;
  table_number: number | null;
  order_channel: DigitalOrderChannel;
  status: DigitalOrderStatus;
  payment_method: PaymentMethod;
  payment_proof_url: string | null;
  customer_note: string | null;
  subtotal: number;
  approved_by: string | null;
  approved_at: string | null;
  rejected_reason: string | null;
  transaction_id: string | null;
  created_at: string;
  items: ApiDigitalOrderItem[];
  addons: ApiDigitalOrderAddon[];
  delivery: ApiDeliveryDetail | null;
  /** Only set by GET /deliveries (rider "For Pick Up" tab keys off 'ready'). */
  kitchen_status?: string | null;
  /** Advance order: when the customer wants it (null = as soon as possible). */
  scheduled_for?: string | null;
  packaging_fee?: number;
  boat_deposit?: number;
  /** Set by GET /digital-orders/board only. */
  stage?: DigitalBoardStage | null;
  pos_order_number?: number | null;
  payment_status?: string | null;
  edit_revision?: number;
  changes?: ApiOnlineOrderChange[];
}

/** One cashier change to an online order: who, when, what and why. */
export interface ApiOnlineOrderChange {
  id?: string;
  kind: 'payment' | 'items' | 'schedule';
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  reason: string;
  reference: string | null;
  changed_by_name: string | null;
  created_at: string;
}

/** The cashier's Online tab in Order Queue. */
export type DigitalBoardStage = 'pending' | 'in_queue' | 'out_for_delivery' | 'completed';

export function fetchDigitalBoard(): Promise<ApiDigitalOrder[]> {
  return request('/digital-orders/board');
}

/** Logs the payment if still unpaid (cash unless told otherwise), marks a delivery delivered, closes the ticket. */
export function completeOnlineOrder(
  id: string,
  paidWith?: { payment_method: string; reference: string | null; cash_part?: number | null },
): Promise<{ id: string; stage: 'completed' }> {
  return request(`/digital-orders/${id}/complete`, { method: 'POST', ...(paidWith ? { body: JSON.stringify(paidWith) } : {}) });
}

export function changeOnlineOrderPayment(
  id: string,
  body: { payment_method: string; reason: string; reference: string | null },
): Promise<{ id: string }> {
  return request(`/digital-orders/${id}/payment-method`, { method: 'POST', body: JSON.stringify(body) });
}

export function editOnlineOrderItems(
  id: string,
  body: { items: { product_size_id: string; quantity: number; held_ingredients: string[] }[]; reason: string; expected_revision: number },
): Promise<{ id: string; total: number; difference: number }> {
  return request(`/digital-orders/${id}/items`, { method: 'PUT', body: JSON.stringify(body) });
}

export function scheduleOnlineOrder(id: string, body: { scheduled_for: string; reason: string }): Promise<{ id: string; scheduled_for: string }> {
  return request(`/digital-orders/${id}/schedule`, { method: 'POST', body: JSON.stringify(body) });
}

export function fetchDigitalOrders(status?: DigitalOrderStatus, recentDays?: number): Promise<ApiDigitalOrder[]> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (recentDays) params.set('recent_days', String(recentDays));
  const query = params.toString();
  return request(`/digital-orders${query ? `?${query}` : ''}`);
}

export function approveDigitalOrder(id: string): Promise<ApiDigitalOrder> {
  return request(`/digital-orders/${id}/approve`, { method: 'POST' });
}

export function rejectDigitalOrder(id: string, reason?: string): Promise<ApiDigitalOrder> {
  return request(`/digital-orders/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

export interface ApiIngredient {
  id: string;
  name: string;
  category: string | null;
  base_unit: string;
  suggested_reorder_unit: string | null;
  cost_volatility: string | null;
  cost_volatility_tier: string | null;
  shelf_life_note: string | null;
  used_in_note: string | null;
  current_stock: number;
  reorder_threshold: number;
  needs_review: boolean;
  unit_cost: number | null;
  // Placement on the client's stock sheet (migration 0080); absent before it runs.
  station?: string | null;
  sheet_section?: string | null;
  sort_order?: number | null;
  /** Migration 0086: last physical count (null = not counted since the stock reset). */
  last_counted_at?: string | null;
  /** Migration 0086: set when made in batches. */
  prep_yield?: number | null;
  /** Migration 0087: false = removed from inventory (kept for history). */
  active?: boolean;
}

export function fetchInventory(opts?: { includeInactive?: boolean }): Promise<ApiIngredient[]> {
  return request(opts?.includeInactive ? '/inventory?include_inactive=true' : '/inventory');
}

/** Not part of inventory any more (0087): hidden from counts, alerts and
 * pickers, history kept. Refused (409) while a recipe still uses it. */
export function removeIngredient(id: string): Promise<ApiIngredient> {
  return request(`/inventory/${id}/remove`, { method: 'POST' });
}

export function restoreIngredient(id: string): Promise<ApiIngredient> {
  return request(`/inventory/${id}/restore`, { method: 'POST' });
}

/** The ingredient a Station Items row is (linking or creating it), so it can
 * go into a menu recipe without typing it in again. */
export function stockItemAsIngredient(stockItemId: string): Promise<ApiIngredient> {
  return request(`/stock-items/${stockItemId}/as-ingredient`, { method: 'POST' });
}

export interface CreateIngredientPayload {
  name: string;
  base_unit: string;
  category?: string;
  suggested_reorder_unit?: string;
  reorder_threshold?: number;
  /** Where it goes on EOD Stock Count; without one it lands on Unsorted. */
  station?: StockStation;
  sheet_section?: string | null;
}

// Executive-only (services/api-fastapi/app/routers/inventory.py's
// create_ingredient) -- until this existed there was no way anywhere in the
// app to add a brand-new ingredient; Menu Editing's Recipe tab could only
// pick one that already existed.
export function createIngredient(body: CreateIngredientPayload): Promise<ApiIngredient> {
  return request('/inventory', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchIngredient(id: string): Promise<ApiIngredient> {
  return request(`/inventory/${id}`);
}

export interface ApiExpiringIngredient {
  ingredient_id: string;
  ingredient_name: string;
  base_unit: string;
  expiry_date: string;
  days_until_expiry: number;
}

export function fetchExpiringSoon(days = 7): Promise<ApiExpiringIngredient[]> {
  return request(`/inventory/expiring-soon?days=${days}`);
}

export interface ApiLowStockStockItem {
  id: string;
  name: string;
  station: StockStation;
  current_stock: number;
  reorder_threshold: number;
  unit: string | null;
}

export interface ApiLowStockSummary {
  ingredient_count: number;
  stock_item_count: number;
  ingredients: ApiLowStockIngredient[];
  stock_items: ApiLowStockStockItem[];
}

export function fetchLowStockSummary(): Promise<ApiLowStockSummary> {
  return request('/inventory/low-stock-summary');
}

export function countStock(
  ingredientId: string,
  /** batches_made: batches spotted at the EOD count, recorded before the count. */
  body: { employee_id: string; counted_stock: number; batches_made?: number }
): Promise<{ ingredient: ApiIngredient; movement: unknown; variance: number }> {
  return request(`/inventory/${ingredientId}/count`, { method: 'POST', body: JSON.stringify(body) });
}

export type CostVolatilityTier = 'low' | 'low_medium' | 'medium' | 'medium_high' | 'high';

export interface UpdateIngredientRequest {
  name?: string;
  category?: string | null;
  base_unit?: string;
  suggested_reorder_unit?: string | null;
  reorder_threshold?: number;
  cost_volatility?: string | null;
  cost_volatility_tier?: CostVolatilityTier | null;
  shelf_life_note?: string | null;
  used_in_note?: string | null;
  unit_cost?: number | null;
  /** EOD Stock Count placement (0080); station null = Unsorted. */
  station?: StockStation | null;
  sheet_section?: string | null;
  sort_order?: number | null;
  /** The "Verify" flag. */
  needs_review?: boolean;
  /** What was paid, for the price history: "P1050 for 2 kg". */
  price_paid?: number;
  purchase_qty?: number;
  purchase_unit?: string;
  /** Base units in one purchase_unit (kg -> 1000 for an ingredient in g). */
  purchase_base_qty?: number;
  cost_note?: string;
}

export function updateIngredient(id: string, body: UpdateIngredientRequest): Promise<ApiIngredient> {
  return request(`/inventory/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export interface ApiIngredientRecipeUsage {
  product_name: string;
  size_label: string;
  qty_per_serving: number;
  unit: string;
}

export function fetchIngredientRecipeUsage(id: string): Promise<ApiIngredientRecipeUsage[]> {
  return request(`/inventory/${id}/recipe-usage`);
}

// 0030: Ingredient Stock's New Stocks/Beginning/Usage/Ending, computed the
// same way Station Items' already is (0028) -- see
// services/api-fastapi/app/routers/inventory.py's module docstring.
export interface ApiIngredientDailySummary {
  ingredient_id: string;
  count_date: string;
  beginning: number;
  beginning_source: 'carry_forward' | 'fallback';
  new_stocks: number;
  usage: number;
  ending: number;
  notes: string | null;
  needs_verification: boolean;
  overrides: Partial<Record<StockSummaryField, FieldOverride>>;
}

export interface IngredientFieldOverrideRequest {
  field: StockSummaryField;
  corrected_value: number;
  reason: string;
  employee_id: string;
  count_date?: string;
}

export function fetchIngredientCountEntries(params?: { date?: string }): Promise<ApiIngredientDailySummary[]> {
  const qs = new URLSearchParams();
  if (params?.date) qs.set('date', params.date);
  const query = qs.toString();
  return request(`/inventory/count-entries${query ? `?${query}` : ''}`);
}

export function overrideIngredientField(
  ingredientId: string,
  body: IngredientFieldOverrideRequest
): Promise<ApiIngredientDailySummary> {
  return request(`/inventory/${ingredientId}/field-override`, { method: 'POST', body: JSON.stringify(body) });
}

// 0028 adds sale_consumption/sale_consumption_reversal (Station Items'
// auto-deduction on sale/void) alongside the pre-existing manual types.
export type MovementType =
  | 'trans_in'
  | 'trans_out'
  | 'delivery'
  | 'transfer_in'
  | 'transfer_out'
  | 'count_adjustment'
  | 'sale_consumption'
  | 'sale_consumption_reversal';

export interface CreateInventoryMovementRequest {
  // Exactly one of ingredient_id/stock_item_id (0028).
  ingredient_id?: string | null;
  stock_item_id?: string | null;
  type: MovementType;
  department?: Department | null;
  quantity: number;
  reason?: string | null;
  reference_id?: string | null;
  employee_id: string;
  unit_cost_snapshot?: number | null;
  expiry_date?: string | null;
  entered_quantity?: number | null;
  entered_unit?: string | null;
}

export interface ApiInventoryMovement {
  id: string;
  ingredient_id: string | null;
  stock_item_id: string | null;
  type: MovementType;
  department: Department | null;
  quantity: number;
  reason: string | null;
  reference_id: string | null;
  employee_id: string;
  unit_cost_snapshot: number | null;
  expiry_date: string | null;
  /** What the logger typed when using a non-base unit ("2" "pack"). */
  entered_quantity?: number | null;
  entered_unit?: string | null;
  created_at: string;
}

/** A named multiple of an item's base unit (migration 0061), e.g. pack = 100 sheets. */
export interface ApiItemUnit {
  id: string;
  ingredient_id: string | null;
  stock_item_id: string | null;
  name: string;
  base_qty: number;
  created_at: string;
}

export function fetchItemUnits(): Promise<ApiItemUnit[]> {
  return request('/item-units');
}

export function createItemUnit(body: {
  ingredient_id?: string;
  stock_item_id?: string;
  name: string;
  base_qty: number;
}): Promise<ApiItemUnit> {
  return request('/item-units', { method: 'POST', body: JSON.stringify(body) });
}

/** Switch an item's main unit and convert its stock, sizes, recipe and batch
 * lines and count history: 1 old unit = factor new units (migration 0088). */
export function changeItemBaseUnit(
  kind: 'ingredient' | 'stock_item',
  id: string,
  body: { new_unit: string; factor: number; keep_old_as_size?: boolean }
): Promise<unknown> {
  const path = kind === 'ingredient' ? `/inventory/${id}/change-unit` : `/stock-items/${id}/change-unit`;
  return request(path, { method: 'POST', body: JSON.stringify(body) });
}

export function deleteItemUnit(id: string): Promise<{ status: string }> {
  return request(`/item-units/${id}`, { method: 'DELETE' });
}

export function createInventoryMovement(body: CreateInventoryMovementRequest): Promise<ApiInventoryMovement> {
  return request('/inventory-movements', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchInventoryMovements(params?: {
  ingredient_id?: string;
  stock_item_id?: string;
  type?: MovementType;
  limit?: number;
}): Promise<ApiInventoryMovement[]> {
  const qs = new URLSearchParams();
  if (params?.ingredient_id) qs.set('ingredient_id', params.ingredient_id);
  if (params?.stock_item_id) qs.set('stock_item_id', params.stock_item_id);
  if (params?.type) qs.set('type', params.type);
  if (params?.limit) qs.set('limit', String(params.limit));
  const query = qs.toString();
  return request(`/inventory-movements${query ? `?${query}` : ''}`);
}

// ---------------------------------------------------------------------------
// Physical stock count tool (4 stations)
// ---------------------------------------------------------------------------

export type StockStation = 'tako_snack' | 'cafe_drinks' | 'sushi_kitchen_main' | 'ramen_hot_line';

export interface ApiStockItem {
  id: string;
  name: string;
  station: StockStation;
  category: string | null;
  unit: string | null;
  ingredient_id: string | null;
  ingredient_name: string | null;
  ingredient_current_stock: number | null;
  current_stock: number;
  reorder_threshold: number | null;
  active: boolean;
  needs_review: boolean;
  /** Row position on the client's stock sheet (0079); null sorts last. */
  sort_order?: number | null;
  created_at: string;
  updated_at: string;
}

// 0028: the four sheet fields are computed server-side (auto-filled from
// sales/losses/deliveries/carry-forward), not typed by hand -- see
// services/api-fastapi/app/routers/stock_items.py's module docstring.
// `overrides` holds any field a staff member has flagged-and-corrected for
// this count_date, keyed by field name.
export interface FieldOverride {
  value: number;
  reason: string;
  by: string;
  at: string;
}

export type StockSummaryField = 'beginning' | 'new_stocks' | 'usage' | 'ending';

export interface ApiStockItemDailySummary {
  stock_item_id: string;
  count_date: string;
  beginning: number;
  beginning_source: 'carry_forward' | 'fallback';
  new_stocks: number;
  usage: number;
  ending: number;
  notes: string | null;
  needs_verification: boolean;
  overrides: Partial<Record<StockSummaryField, FieldOverride>>;
}

export interface UpdateStockItemNotesRequest {
  recorded_by: string;
  count_date?: string;
  notes?: string | null;
  needs_verification?: boolean;
}

export interface StockItemFieldOverrideRequest {
  field: StockSummaryField;
  corrected_value: number;
  reason: string;
  employee_id: string;
  count_date?: string;
}

export function fetchStockItems(params?: { station?: StockStation; active_only?: boolean }): Promise<ApiStockItem[]> {
  const qs = new URLSearchParams();
  if (params?.station) qs.set('station', params.station);
  if (params?.active_only !== undefined) qs.set('active_only', String(params.active_only));
  const query = qs.toString();
  return request(`/stock-items${query ? `?${query}` : ''}`);
}

export function createStockItem(body: {
  name: string;
  station: StockStation;
  category?: string | null;
  unit?: string | null;
  ingredient_id?: string | null;
  reorder_threshold?: number | null;
}): Promise<ApiStockItem> {
  return request('/stock-items', { method: 'POST', body: JSON.stringify(body) });
}

export function updateStockItem(
  id: string,
  body: Partial<{
    name: string;
    category: string | null;
    unit: string | null;
    ingredient_id: string | null;
    reorder_threshold: number | null;
    active: boolean;
    needs_review: boolean;
    sort_order: number | null;
  }>
): Promise<ApiStockItem> {
  return request(`/stock-items/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function fetchStockCountEntries(params: { station: StockStation; date?: string }): Promise<ApiStockItemDailySummary[]> {
  const qs = new URLSearchParams({ station: params.station });
  if (params.date) qs.set('date', params.date);
  return request(`/stock-items/count-entries?${qs.toString()}`);
}

export function updateStockItemNotes(stockItemId: string, body: UpdateStockItemNotesRequest): Promise<{ ok: true }> {
  return request(`/stock-items/${stockItemId}/notes`, { method: 'POST', body: JSON.stringify(body) });
}

export function overrideStockItemField(
  stockItemId: string,
  body: StockItemFieldOverrideRequest
): Promise<ApiStockItemDailySummary> {
  return request(`/stock-items/${stockItemId}/field-override`, { method: 'POST', body: JSON.stringify(body) });
}

// ---------------------------------------------------------------------------
// Stock consumption rules (0028) -- the recipe_items equivalent for stock
// items, authored from Station Items' Manage Catalog tab.
// ---------------------------------------------------------------------------

export type StockConsumptionTrigger = 'per_product_unit' | 'per_transaction';

export interface ApiStockConsumptionRule {
  id: string;
  stock_item_id: string;
  trigger_type: StockConsumptionTrigger;
  product_size_id: string | null;
  product_name: string | null;
  size_label: string | null;
  order_type: OrderType | null;
  qty_per_unit: number;
  scale_by_guest_count: boolean;
  active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateStockConsumptionRuleRequest {
  stock_item_id: string;
  trigger_type: StockConsumptionTrigger;
  product_size_id?: string | null;
  order_type?: OrderType | null;
  qty_per_unit: number;
  scale_by_guest_count?: boolean;
  active?: boolean;
  notes?: string | null;
}

export interface UpdateStockConsumptionRuleRequest {
  qty_per_unit?: number;
  scale_by_guest_count?: boolean;
  active?: boolean;
  notes?: string | null;
}

export function fetchStockConsumptionRules(params?: { stock_item_id?: string }): Promise<ApiStockConsumptionRule[]> {
  const qs = new URLSearchParams();
  if (params?.stock_item_id) qs.set('stock_item_id', params.stock_item_id);
  const query = qs.toString();
  return request(`/stock-consumption-rules${query ? `?${query}` : ''}`);
}

export function createStockConsumptionRule(body: CreateStockConsumptionRuleRequest): Promise<ApiStockConsumptionRule> {
  return request('/stock-consumption-rules', { method: 'POST', body: JSON.stringify(body) });
}

export function updateStockConsumptionRule(
  id: string,
  body: UpdateStockConsumptionRuleRequest
): Promise<ApiStockConsumptionRule> {
  return request(`/stock-consumption-rules/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteStockConsumptionRule(id: string): Promise<{ ok: true }> {
  return request(`/stock-consumption-rules/${id}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Loss records
// ---------------------------------------------------------------------------

export type LossReason = 'spoilage' | 'breakage' | 'comp' | 'prep_error' | 'shrinkage';

export interface CreateLossRecordRequest {
  // Exactly one of ingredient_id/stock_item_id (0028).
  ingredient_id?: string | null;
  stock_item_id?: string | null;
  product_id?: string | null;
  employee_id: string;
  reason: LossReason;
  quantity: number;
  unit_cost?: number | null;
  cost_impact?: number | null;
  photo_url?: string | null;
  skip_stock_deduction?: boolean;
}

export interface ApiLossRecord {
  id: string;
  ingredient_id: string | null;
  stock_item_id: string | null;
  product_id: string | null;
  employee_id: string;
  reason: LossReason;
  quantity: number;
  cost_impact: number;
  photo_url: string | null;
  skip_stock_deduction: boolean;
  created_at: string;
}

export function createLossRecord(body: CreateLossRecordRequest): Promise<ApiLossRecord> {
  return request('/loss-records', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchLossRecords(limit = 50): Promise<ApiLossRecord[]> {
  return request(`/loss-records?limit=${limit}`);
}

// ---------------------------------------------------------------------------
// Utility logs
// ---------------------------------------------------------------------------

export type UtilityType = 'electricity' | 'water' | 'gas';

export interface CreateUtilityLogRequest {
  utility_type: UtilityType;
  business_date: string;
  reading_start?: number | null;
  reading_end?: number | null;
  quantity?: number | null;
  unit_label?: string | null;
  days_covered?: number | null;
  unit_cost: number;
  recorded_by: string;
}

export interface ApiUtilityLog {
  id: string;
  utility_type: UtilityType;
  business_date: string;
  reading_start: number | null;
  reading_end: number | null;
  quantity: number | null;
  unit_label: string | null;
  days_covered: number | null;
  unit_cost: number;
  recorded_by: string;
  created_at: string;
  updated_at: string;
}

export function createUtilityLog(body: CreateUtilityLogRequest): Promise<ApiUtilityLog> {
  return request('/utility-logs', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchUtilityLogs(limit = 50): Promise<ApiUtilityLog[]> {
  return request(`/utility-logs?limit=${limit}`);
}

// ---------------------------------------------------------------------------
// Employees
// ---------------------------------------------------------------------------

export interface ApiEmployee {
  id: string;
  full_name: string | null;
  role: UserRole;
  department: Department | null;
  position: string | null;
  pay_rate: number;
  employee_number: string | null;
  active: boolean;
  extra_pages: string[];
  // Executive-only -- null for any other caller (masked server-side).
  email: string | null;
  current_password: string | null;
  current_pin: string | null;
}

export function fetchEmployees(): Promise<ApiEmployee[]> {
  return request('/employees');
}

export interface CreateEmployeeRequest {
  full_name: string;
  role?: UserRole;
  department?: Department | null;
  position?: string | null;
  pay_rate?: number;
  extra_pages?: string[];
}

export interface ApiEmployeeCreated {
  id: string;
  full_name: string | null;
  role: UserRole;
  department: Department | null;
  position: string | null;
  pay_rate: number;
  employee_number: string | null;
  email: string;
  default_password: string;
  default_pin: string;
  extra_pages: string[];
}

export function createEmployee(body: CreateEmployeeRequest): Promise<ApiEmployeeCreated> {
  return request('/employees', { method: 'POST', body: JSON.stringify(body) });
}

export function resetEmployeePassword(employeeId: string): Promise<{ temporary_password: string }> {
  return request(`/employees/${employeeId}/reset-password`, { method: 'POST' });
}

/** currentPassword is required for a normal change from Settings; the forced
 * first-login change (still on a temporary password) omits it. */
export function changeOwnPassword(newPassword: string, currentPassword?: string, fullName?: string): Promise<{ status: string }> {
  return request('/me/change-password', {
    method: 'POST',
    body: JSON.stringify({ new_password: newPassword, current_password: currentPassword ?? null, full_name: fullName ?? null }),
  });
}

/** Employee ID (EMP-xxxx) -> login email, before sign-in (no session yet). */
export async function resolveLoginEmail(identifier: string): Promise<string> {
  const response = await fetch(`${API_BASE_URL}/auth/resolve-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier }),
  });
  if (response.status === 404) throw new Error('No active employee with that ID');
  if (response.status === 429) throw new Error('Too many attempts -- wait a minute and try again');
  if (!response.ok) throw new Error('Could not look up that employee ID');
  return ((await response.json()) as { email: string }).email;
}

/** Pulls FastAPI's `detail` out of request()'s "API ... failed: 400 {json}" message. */
export function apiErrorDetail(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  const json = err.message.slice(err.message.indexOf('{'));
  try {
    const detail = (JSON.parse(json) as { detail?: unknown }).detail;
    if (typeof detail === 'string') return detail;
    if (Array.isArray(detail) && detail[0]?.msg) return String(detail[0].msg);
  } catch {
    /* not JSON */
  }
  return err.message || fallback;
}

export function setEmployeePin(employeeId: string, pin: string): Promise<{ status: string }> {
  return request(`/employees/${employeeId}/pin`, { method: 'PATCH', body: JSON.stringify({ pin }) });
}

export function setEmployeeActive(employeeId: string, active: boolean): Promise<ApiEmployee> {
  return request(`/employees/${employeeId}`, { method: 'PATCH', body: JSON.stringify({ active }) });
}

export interface UpdateEmployeeProfileRequest {
  full_name?: string;
  department?: Department | null;
  position?: string | null;
  pay_rate?: number;
}

export function updateEmployeeProfile(employeeId: string, body: UpdateEmployeeProfileRequest): Promise<ApiEmployee> {
  return request(`/employees/${employeeId}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteEmployee(employeeId: string): Promise<{ status: string }> {
  return request(`/employees/${employeeId}`, { method: 'DELETE' });
}

export interface UpdateEmployeeAccessRequest {
  role?: UserRole;
  extra_pages?: string[];
}

export function updateEmployeeAccess(employeeId: string, body: UpdateEmployeeAccessRequest): Promise<ApiEmployee> {
  return request(`/employees/${employeeId}/access`, { method: 'PATCH', body: JSON.stringify(body) });
}

// ---------------------------------------------------------------------------
// HR: attendance, payroll, holidays, pay rules, overrides, audit log
// ---------------------------------------------------------------------------

export type DayScenario =
  | 'regular_day'
  | 'regular_holiday'
  | 'regular_holiday_rest_day'
  | 'special_non_working'
  | 'special_non_working_rest_day'
  | 'special_working'
  | 'rest_day';

export type HolidayType = 'regular_holiday' | 'special_non_working' | 'special_working';
export type AttendanceStatus = 'working' | 'completed';
export type PayrollOverrideField = 'regular_hours' | 'overtime_hours' | 'night_diff_hours' | 'day_scenario';

export interface ApiAttendanceLog {
  id: string;
  employee_id: string;
  kiosk_id: string | null;
  clock_in: string;
  clock_out: string | null;
  date: string;
  hours_worked: number | null;
  regular_hours: number | null;
  overtime_hours: number | null;
  night_diff_hours: number | null;
  is_rest_day: boolean;
  holiday_id: string | null;
  day_scenario: DayScenario | null;
  status: AttendanceStatus;
  auto_closed: boolean;
  created_at: string;
  updated_at: string;
}

export function fetchMyAttendance(): Promise<ApiAttendanceLog | null> {
  return request('/attendance/me');
}

export function fetchAttendance(params?: { date_from?: string; date_to?: string; employee_id?: string }): Promise<ApiAttendanceLog[]> {
  const qs = new URLSearchParams();
  if (params?.date_from) qs.set('date_from', params.date_from);
  if (params?.date_to) qs.set('date_to', params.date_to);
  if (params?.employee_id) qs.set('employee_id', params.employee_id);
  const query = qs.toString();
  return request(`/attendance${query ? `?${query}` : ''}`);
}

export interface ApiPayrollRow {
  employee_id: string;
  employee_name: string;
  position: string | null;
  hours_worked: number;
  pay_rate: number;
  regular_hours: number | null;
  overtime_hours: number | null;
  night_diff_hours: number | null;
  regular_pay: number | null;
  overtime_pay: number | null;
  holiday_pay: number | null;
  night_diff_pay: number | null;
  total_pay: number;
}

export interface ApiPayrollSummary {
  period_start: string;
  period_end: string;
  rows: ApiPayrollRow[];
  total_hours: number;
  total_pay: number;
  employee_count: number;
  validation: { attendance_complete: boolean; holiday_configured: boolean; pending_overrides: number };
}

export function fetchAttendanceSummary(params: { date_from: string; date_to: string }): Promise<ApiPayrollSummary> {
  return request(`/attendance/summary?date_from=${params.date_from}&date_to=${params.date_to}`);
}

export interface ApiPayrollRecord {
  id: string;
  period_start: string;
  period_end: string;
  total_hours: number;
  total_pay: number;
  employee_count: number;
  generated_by: string;
  created_at: string;
  items: unknown[];
}

export function generatePayroll(body: { period_start: string; period_end: string }): Promise<ApiPayrollRecord> {
  return request('/payroll', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchPayrollRecords(limit = 50): Promise<ApiPayrollRecord[]> {
  return request(`/payroll?limit=${limit}`);
}

export function fetchPayrollRecord(id: string): Promise<ApiPayrollRecord> {
  return request(`/payroll/${id}`);
}

export function fetchPayrollReceiptPdf(employeeId: string, periodStart: string, periodEnd: string): Promise<Blob> {
  return requestBlob(
    `/payroll/receipt.pdf?employee_id=${employeeId}&period_start=${periodStart}&period_end=${periodEnd}`
  );
}

export function fetchPayrollReceiptsZip(periodStart: string, periodEnd: string): Promise<Blob> {
  return requestBlob(`/payroll/receipts.zip?period_start=${periodStart}&period_end=${periodEnd}`);
}

export interface ApiHoliday {
  id: string;
  holiday_date: string;
  name: string;
  holiday_type: HolidayType;
  is_recurring: boolean;
  created_at: string;
}

export function fetchHolidays(year: number): Promise<ApiHoliday[]> {
  return request(`/hr/holidays?year=${year}`);
}

export function createHoliday(body: { holiday_date: string; name: string; holiday_type: HolidayType; is_recurring?: boolean }): Promise<ApiHoliday> {
  return request('/hr/holidays', { method: 'POST', body: JSON.stringify(body) });
}

export function updateHoliday(
  id: string,
  body: Partial<{ holiday_date: string; name: string; holiday_type: HolidayType; is_recurring: boolean }>
): Promise<ApiHoliday> {
  return request(`/hr/holidays/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteHoliday(id: string): Promise<{ deleted: boolean }> {
  return request(`/hr/holidays/${id}`, { method: 'DELETE' });
}

export interface ApiPayRule {
  id: string;
  scenario_key: DayScenario;
  not_worked_pct: number;
  first_8hr_pct: number;
  ot_addon_pct: number;
  night_diff_addon_pct: number;
  updated_at: string;
  updated_by: string | null;
}

export function fetchPayRules(): Promise<ApiPayRule[]> {
  return request('/hr/pay-rules');
}

export function updatePayRule(
  scenarioKey: DayScenario,
  body: Partial<{ not_worked_pct: number; first_8hr_pct: number; ot_addon_pct: number; night_diff_addon_pct: number }>
): Promise<ApiPayRule> {
  return request(`/hr/pay-rules/${scenarioKey}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export interface ApiPayrollOverride {
  id: string;
  attendance_log_id: string;
  field: PayrollOverrideField;
  old_value: string | null;
  new_value: string;
  reason: string;
  requested_by: string;
  approved_by: string | null;
  created_at: string;
  approved_at: string | null;
}

export function createPayrollOverride(body: {
  attendance_log_id: string;
  field: PayrollOverrideField;
  new_value: string;
  reason: string;
}): Promise<ApiPayrollOverride> {
  return request('/hr/payroll-overrides', { method: 'POST', body: JSON.stringify(body) });
}

export function approvePayrollOverride(id: string): Promise<ApiPayrollOverride> {
  return request(`/hr/payroll-overrides/${id}/approve`, { method: 'PATCH' });
}

export interface ApiPayrollAuditLogEntry {
  id: string;
  actor_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  old_value: unknown;
  new_value: unknown;
  reason: string | null;
  created_at: string;
}

export function fetchPayrollAuditLog(params?: { entity_type?: string; limit?: number }): Promise<ApiPayrollAuditLogEntry[]> {
  const qs = new URLSearchParams();
  if (params?.entity_type) qs.set('entity_type', params.entity_type);
  if (params?.limit) qs.set('limit', String(params.limit));
  const query = qs.toString();
  return request(`/hr/payroll-audit-log${query ? `?${query}` : ''}`);
}

// ---------------------------------------------------------------------------
// Dashboard summary (Command Center) / analytics (Trend Analysis)
// ---------------------------------------------------------------------------

export interface ApiLowStockIngredient {
  id: string;
  name: string;
  current_stock: number;
  reorder_threshold: number;
  base_unit: string;
}

export interface ApiUtilityCostBreakdown {
  utility_type: UtilityType;
  cost: number;
}

export interface ApiDepartmentBreakdown {
  department: Department;
  item_revenue: number;
  item_count: number;
}

export interface ApiDashboardSummary {
  date: string;
  revenue: number;
  discount_total: number;
  tax_total: number;
  order_count: number;
  loss_total: number;
  low_stock_ingredients: ApiLowStockIngredient[];
  utility_cost_today: number;
  utility_breakdown: ApiUtilityCostBreakdown[];
  by_department: ApiDepartmentBreakdown[];
  by_order_source: { order_source: OrderSource; order_count: number; revenue: number }[];
  staff_clocked_in: number | null;
  hr_available: boolean;
}

export function fetchDashboardSummary(onDate?: string): Promise<ApiDashboardSummary> {
  return request(`/dashboard/summary${onDate ? `?date=${onDate}` : ''}`);
}

export type SalesPeriod = 'day' | 'week' | 'month';

export interface ApiSalesInsights {
  period: SalesPeriod;
  anchor: string;
  period_start: string;
  period_end: string;
  as_of: string;
  comparison_start: string;
  comparison_end: string;
  revenue: number;
  order_count: number;
  average_order_value: number;
  previous_revenue: number;
  previous_order_count: number;
  revenue_change_pct: number | null;
  by_order_type: {
    order_type: OrderType | 'unspecified';
    revenue: number;
    order_count: number;
    average_order_value: number;
    share_pct: number;
    previous_revenue: number;
    change_pct: number | null;
  }[];
  by_order_source: { order_source: OrderSource | 'unspecified'; revenue: number; order_count: number }[];
  by_payment_method: { payment_method: string; revenue: number; order_count: number }[];
  by_payment_source: { order_source: OrderSource | 'unspecified'; payment_method: string; revenue: number; order_count: number }[];
  series: { bucket: string; revenue: number; order_count: number }[];
  categories: {
    category: string;
    quantity_sold: number;
    item_revenue: number;
    items: { product_id: string; product_size_id: string; product_name: string; size_label: string; category: string; quantity_sold: number; item_revenue: number }[];
  }[];
  peak_hour: number | null;
}

export function fetchSalesInsights(period: SalesPeriod, anchor: string): Promise<ApiSalesInsights> {
  const params = new URLSearchParams({ period, anchor });
  return request(`/dashboard/sales-insights?${params}`);
}

export interface ApiTrendInsights {
  date_from: string;
  date_to: string;
  as_of: string;
  comparison_start: string;
  comparison_end: string;
  partial_current_day: boolean;
  kpis: {
    revenue: number; previous_revenue: number; revenue_change_pct: number | null;
    order_count: number; previous_order_count: number; order_change_pct: number | null;
    average_order_value: number; previous_average_order_value: number; average_order_value_change_pct: number | null;
  };
  daily: { date: string; previous_date: string; revenue: number; order_count: number; previous_revenue: number; previous_order_count: number }[];
  heatmap: { weekday: number; hour: number; order_count: number }[];
  sources: { source: string; revenue: number; order_count: number; revenue_share_pct: number; order_share_pct: number }[];
  fulfillment: { fulfillment: string; revenue: number; order_count: number; revenue_share_pct: number; order_share_pct: number }[];
  categories: { category: string; quantity_sold: number; gross_item_sales: number; share_pct: number }[];
  gross_item_sales: number;
  top_products: { product_id: string; name: string; category: string; quantity_sold: number; gross_item_sales: number; previous_quantity_sold: number; quantity_change_pct: number | null }[];
  slowest_products: { product_id: string; name: string; category: string; quantity_sold: number; gross_item_sales: number }[];
  pairings: { product_a: string; product_b: string; order_count: number; order_share_pct: number }[];
  addon_attach: { order_count: number; rate_pct: number; addons: { addon_id: string; name: string; quantity: number; gross_sales: number }[] };
  sizes: { product_id: string; product_size_id: string; product_name: string; size_label: string; quantity_sold: number; gross_item_sales: number; share_of_product_pct: number }[];
  discounts: { name: string; order_count: number; order_revenue: number; discount_amount: number; order_share_pct: number; revenue_share_pct: number }[];
  barangays: { barangay: string; revenue: number; order_count: number }[];
  dine_in_guests: { average: number | null; orders_with_count: number; dine_in_orders: number };
}

export function fetchTrendInsights(dateFrom: string, dateTo: string): Promise<ApiTrendInsights> {
  const params = new URLSearchParams({ date_from: dateFrom, date_to: dateTo });
  return request(`/analytics/trend-insights?${params}`);
}

export interface ApiSalesTrendPoint {
  date: string;
  revenue: number;
  order_count: number;
}

export interface ApiSalesTrend {
  date_from: string;
  date_to: string;
  points: ApiSalesTrendPoint[];
  total_revenue: number;
  total_orders: number;
}

export function fetchSalesTrend(params?: { date_from?: string; date_to?: string }): Promise<ApiSalesTrend> {
  const qs = new URLSearchParams();
  if (params?.date_from) qs.set('date_from', params.date_from);
  if (params?.date_to) qs.set('date_to', params.date_to);
  const query = qs.toString();
  return request(`/analytics/sales-trend${query ? `?${query}` : ''}`);
}

export interface ApiTopProductRow {
  product_id: string;
  product_name: string;
  quantity_sold: number;
  revenue: number;
}

export interface ApiTopProducts {
  date_from: string;
  date_to: string;
  products: ApiTopProductRow[];
}

export function fetchTopProducts(params?: { date_from?: string; date_to?: string; limit?: number }): Promise<ApiTopProducts> {
  const qs = new URLSearchParams();
  if (params?.date_from) qs.set('date_from', params.date_from);
  if (params?.date_to) qs.set('date_to', params.date_to);
  if (params?.limit) qs.set('limit', String(params.limit));
  const query = qs.toString();
  return request(`/analytics/top-products${query ? `?${query}` : ''}`);
}

// ---------------------------------------------------------------------------
// P&L (executive-only)
// ---------------------------------------------------------------------------

export type PnLPeriod = 'today' | 'week' | 'month';

export interface ApiPnLCostBreakdown {
  cogs: number;
  payroll: number;
  utilities: number;
  losses: number;
  delivery_rider_payouts: number;
  register_expenses: number;
}

export interface ApiPnLDepartmentMargin {
  department: Department;
  revenue: number;
  cogs: number;
  margin: number;
  margin_pct: number | null;
}

export interface ApiPnLLossByReason {
  reason: LossReason;
  cost_impact: number;
}

export interface ApiPnL {
  period: PnLPeriod;
  date_from: string;
  date_to: string;
  revenue: number;
  discount_total: number;
  tax_total: number;
  order_count: number;
  gross_profit: number;
  net_profit: number;
  food_cost_pct: number | null;
  costs: ApiPnLCostBreakdown;
  losses_by_reason: ApiPnLLossByReason[];
  department_margins: ApiPnLDepartmentMargin[];
  ingredients_missing_cost: number;
  ingredients_total: number;
  unfulfilled_bundle_sales: number;
  unresolved_bundle_costs?: number;
  payroll_employee_count: number;
}

export function fetchPnL(period: PnLPeriod): Promise<ApiPnL> {
  return request(`/pnl?period=${period}`);
}

// ---------------------------------------------------------------------------
// Oishii AI
// ---------------------------------------------------------------------------

export interface ApiOishiAiChartPoint {
  label: string;
  value: number;
}

export interface ApiOishiAiChartSeries {
  name: string;
  data: ApiOishiAiChartPoint[];
}

export interface ApiOishiAiChartSpec {
  type: 'bar' | 'line';
  title: string;
  series: ApiOishiAiChartSeries[];
}

export interface ApiOishiAiQueryResponse {
  answer: string;
  chart: ApiOishiAiChartSpec | null;
}

export function queryOishiAi(question: string): Promise<ApiOishiAiQueryResponse> {
  return request('/ai/query', { method: 'POST', body: JSON.stringify({ question }) });
}

// ---------------------------------------------------------------------------
// Business settings (VAT rate)
// ---------------------------------------------------------------------------

export interface ApiBusinessSettings {
  vat_rate: number;
  open_time: string;
  close_time: string;
  closed_weekdays: number[];
  updated_at: string;
  updated_by: string | null;
  // Receipt (order slip) details, Settings -> Receipt details (migration 0059).
  receipt_business_name?: string | null;
  receipt_address?: string | null;
  receipt_phone?: string | null;
  receipt_tin?: string | null;
  receipt_footer?: string | null;
  /** Free item for the first online order each day; null = promo off (0078). */
  first_order_promo_size_id?: string | null;
  /** PH date "not accepting online orders" was switched on (0093). */
  online_orders_paused_on?: string | null;
  /** Dates with no online ordering at all (0094). */
  online_orders_closed_dates?: string[];
}

/** Replace the dates with no online ordering (managers). */
export function setOnlineOrdersClosedDates(dates: string[]): Promise<{ dates: string[] }> {
  return request('/online-orders/closed-dates', { method: 'PUT', body: JSON.stringify({ dates }) });
}

/** Switch delivery/pickup online orders off for the rest of today, or back on. */
export function setOnlineOrdersPaused(paused: boolean): Promise<{ paused: boolean }> {
  return request('/online-orders/pause', { method: 'POST', body: JSON.stringify({ paused }) });
}

export function fetchBusinessSettings(): Promise<ApiBusinessSettings> {
  return request('/settings/business');
}

export function updateBusinessSettings(
  body: Partial<{
    vat_rate: number;
    open_time: string;
    close_time: string;
    closed_weekdays: number[];
    receipt_business_name: string;
    receipt_address: string;
    receipt_phone: string;
    receipt_tin: string;
    receipt_footer: string;
    first_order_promo_enabled: boolean;
  }>
): Promise<ApiBusinessSettings> {
  return request('/settings/business', { method: 'PATCH', body: JSON.stringify(body) });
}

// ---------------------------------------------------------------------------
// Table reservations
// ---------------------------------------------------------------------------

export type TableShape = 'square' | 'rectangle' | 'round';

export interface ApiTable {
  id: string;
  label: string;
  capacity: number;
  active: boolean;
  pos_table_number: number | null;
  pos_x: number | null;
  pos_y: number | null;
  shape: TableShape;
  width: number;
  height: number;
  floor_group: string;
  capacity_min: number | null;
  capacity_max: number | null;
  needs_layout_review: boolean;
  created_at: string;
  updated_at: string;
}

export interface TableLayoutInput {
  pos_x?: number;
  pos_y?: number;
  shape?: TableShape;
  width?: number;
  height?: number;
  floor_group?: string;
  capacity_min?: number;
  capacity_max?: number;
}

export function fetchTables(): Promise<ApiTable[]> {
  return request('/tables');
}

export function createTable(
  body: { label: string; capacity: number; pos_table_number?: number | null } & TableLayoutInput
): Promise<ApiTable> {
  return request('/tables', { method: 'POST', body: JSON.stringify(body) });
}

export function updateTable(
  id: string,
  body: Partial<{ label: string; capacity: number; active: boolean; pos_table_number: number | null }> &
    TableLayoutInput
): Promise<ApiTable> {
  return request(`/tables/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export interface PosTableStatus {
  blocked: boolean;
  pos_table_number: number;
  table_id: string | null;
  table_label: string | null;
  reservation: {
    reservation_number: number;
    customer_name: string;
    party_size: number;
    start_time: string;
    end_time: string;
  } | null;
}

export function posTableStatus(tableNumber: number): Promise<PosTableStatus> {
  return request(`/pos/tables/status?table_number=${tableNumber}`);
}

export interface PosTableOverview {
  pos_table_number: number;
  label: string;
  capacity_min: number | null;
  capacity_max: number;
  occupied: boolean;
  reserved: boolean;
  layout_pending?: boolean;
  reservation: {
    reservation_number: number;
    customer_name: string;
    party_size: number;
    start_time: string;
    end_time: string;
  } | null;
}

/** Every active, POS-mapped table + its live state, for the Dine In table
 * picker. One call for the whole floor; the per-table block/override check
 * still runs at charge time (posTableStatus). */
export function fetchPosTablesOverview(): Promise<PosTableOverview[]> {
  return request('/pos/tables/overview');
}

export function overrideTableBlock(body: {
  table_number: number;
  employee_number: string;
  pin: string;
  reason: string;
}): Promise<{ override_id: string }> {
  return request('/pos/tables/override', { method: 'POST', body: JSON.stringify(body) });
}

// --- Business Day cycle (WS-13) --------------------------------------------
// BusinessDayStatus deliberately has no cash_register_total/system_eod_total
// field -- the cashier-facing /today, /open, /close endpoints never return
// them (see BusinessDayStatusOut on the backend); only fetchBusinessDays
// (manager/executive) carries those.

export interface BusinessDayStatus {
  business_date: string;
  is_open: boolean;
  opened_at: string | null;
  menu_confirmed: boolean | null;
  closed_shift_id?: string | null;
}

export interface ApiBusinessDay {
  id: string;
  business_date: string;
  opened_at: string;
  opened_by: string | null;
  menu_confirmed: boolean;
  closed_at: string | null;
  closed_by: string | null;
  cash_register_total: number | null;
  system_eod_total: number | null;
  expenses_total: number;
  variance: number | null;
  report_version?: number | null;
}

export function fetchTodayBusinessDay(): Promise<BusinessDayStatus> {
  return request('/business-days/today');
}

export function openBusinessDay(body: {
  employee_number: string;
  pin: string;
  menu_confirmed: boolean;
  starting_cash: number;
}): Promise<BusinessDayStatus> {
  return request('/business-days/open', { method: 'POST', body: JSON.stringify(body) });
}

export function closeBusinessDay(body: {
  employee_number: string;
  pin: string;
  cash_register_total: number;
}): Promise<BusinessDayStatus> {
  return request('/business-days/close', { method: 'POST', body: JSON.stringify(body) });
}

export interface ShiftMovement {
  id: string;
  time: string;
  staff: string | null;
  purpose: string;
  kind: 'expense' | 'paid_in' | 'owner_transfer' | 'cash_refund';
  amount: number;
}

export interface ShiftReport {
  id: string;
  shift_number: number;
  business_date: string;
  opened_at: string;
  closed_at: string;
  opened_by_name: string | null;
  closed_by_name: string | null;
  store_name: string;
  register_name: string;
  payments: Record<string, number>;
  /** grab_settlement / grab_orders: Grab orders, kept out of gross and net sales (reports closed from 2026-10-21; absent before). */
  /** paid_sales .. voided_orders: Paid sales -> gross sales bridge (reports closed from 2026-11-30; absent before). */
  sales: { gross: number; discounts: number; cash_refunds: number; net: number; taxes: number; order_count: number; grab_settlement?: number; grab_orders?: number; paid_sales?: number; grab_in_paid?: number; pos_delivery_fees?: number; voided_paid?: number; voided_orders?: number };
  cash_drawer: { starting_cash: number; cash_payments: number; cash_refunds: number; paid_in: number; paid_out: number; operating_expenses: number; owner_transfers: number; rider_fees_cash?: number; rider_fees_deductible?: number; boat_deposits_in?: number; boat_deposits_out?: number; expected_cash: number; actual_cash: number | null; difference: number | null };
  entries: ShiftMovement[];
  /** Closed by an End-of-Day override; an executive still has to enter the counted cash. */
  cash_count_pending?: boolean;
  override_note?: string;
  cash_counted_by?: string;
  cash_counted_at?: string;
}

export interface PendingCashCount {
  id: string;
  shift_number: number;
  business_date: string;
  expected_cash: number;
  override_note: string | null;
}

export function fetchPendingCashCounts(): Promise<PendingCashCount[]> {
  return request('/shift-reports/pending-cash-counts');
}

export function recordCashCount(shiftId: string, cashRegisterTotal: number): Promise<{ id: string; actual_cash: number; difference: number }> {
  return request(`/shift-reports/${shiftId}/cash-count`, { method: 'POST', body: JSON.stringify({ cash_register_total: cashRegisterTotal }) });
}

export interface ShiftReportSummary {
  id: string;
  shift_number: number;
  business_date: string;
  opened_at: string;
  closed_at: string;
}

export function fetchShiftReports(): Promise<ShiftReportSummary[]> {
  return request('/shift-reports');
}

export function fetchShiftReport(id: string): Promise<ShiftReport> {
  return request(`/shift-reports/${id}`);
}

export function recordShiftMovement(body: { kind: 'paid_in' | 'owner_transfer' | 'cash_refund'; purpose: string; amount: number; transaction_id?: string }): Promise<unknown> {
  return request('/shift-reports/movements', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchBusinessDays(): Promise<ApiBusinessDay[]> {
  return request('/business-days');
}

export interface ApiBusinessDayItemRow {
  product_id: string;
  product_size_id: string;
  product_name: string;
  size_label: string;
  category: string;
  quantity_sold: number;
  revenue: number;
}

export interface ApiBusinessDayItems {
  business_date: string;
  items: ApiBusinessDayItemRow[];
}

// Total items sold that business day (Business Day Report's expandable
// per-day drill-down) -- same underlying aggregation as fetchTopProducts,
// scoped to one day instead of a range.
export function fetchBusinessDayItems(businessDate: string): Promise<ApiBusinessDayItems> {
  return request(`/business-days/${businessDate}/items`);
}

// --- Refund approval flow (WS-12) ------------------------------------------
// Void is queued-only (see voidTransaction's backend gate); a preparing/ready
// or completed order goes through this instead. createRefund refunds right
// away (2026-11-07, no approval); approve/reject only apply to requests
// filed before that change.

export type RefundStatus = 'pending' | 'approved' | 'rejected';

export interface ApiRefund {
  id: string;
  transaction_id: string;
  requested_by: string;
  requested_at: string;
  reason: string;
  status: RefundStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  order_number: number | null;
  total_amount: number | null;
  kitchen_status: string | null;
  opened_at: string | null;
  order_type: string | null;
  payment_method: string | null;
  cash_part?: number | null;
  payment_status: string | null;
  items: string[];
}

export function createRefund(body: { transaction_id: string; reason: string }): Promise<ApiRefund> {
  return request('/refunds', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchRefunds(): Promise<ApiRefund[]> {
  return request('/refunds');
}

// restoreStock left out = the server's default (give stock back unless the
// order was already completed).
export function approveRefund(refundId: string, restoreStock?: boolean): Promise<ApiRefund> {
  return request(`/refunds/${refundId}/approve`, {
    method: 'POST',
    body: JSON.stringify(restoreStock === undefined ? {} : { restore_stock: restoreStock }),
  });
}

export function rejectRefund(refundId: string): Promise<ApiRefund> {
  return request(`/refunds/${refundId}/reject`, { method: 'POST' });
}

// WS-6 (Phase 5): Floor Plan "Switch table / transfer" -- moves an open
// dine-in order (and its linked seated reservation, if any) to another
// table number.
export function switchTable(transactionId: string, newTableNumber: number): Promise<ApiTransaction> {
  return request(`/transactions/${transactionId}/switch-table`, {
    method: 'POST',
    body: JSON.stringify({ new_table_number: newTableNumber }),
  });
}

// --- Delivery/Pickup + rider panel (WS-7 / WS-8, Phase 6) -------------------

export function fetchDeliveries(status?: 'pending' | 'completed' | 'all'): Promise<ApiDigitalOrder[]> {
  return request(`/deliveries${status ? `?status=${status}` : ''}`);
}

export function markDeliveryDone(digitalOrderId: string): Promise<ApiDigitalOrder> {
  return request(`/deliveries/${digitalOrderId}/done`, { method: 'POST' });
}

export interface ApiDeliveryFee {
  barangay: string;
  zone: string;
  fee: number;
}

// Same public, unauthenticated barangay/fee lookup apps/customer-menu already
// uses for its own delivery form -- reused here (via the authenticated
// request() helper for consistency; the endpoint itself needs no auth) so
// POS Terminal's Delivery order type shows the identical fee schedule.
export function fetchDeliveryFees(): Promise<ApiDeliveryFee[]> {
  return request('/public/delivery-fees');
}

// --- Online payment methods (GCash/Maya/Maribank/... -- admin-manageable) --

export interface ApiOnlinePaymentMethod {
  id: string;
  name: string;
  account_name: string;
  account_number: string;
  qr_code_url: string | null;
  active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CreateOnlinePaymentMethodRequest {
  name: string;
  account_name: string;
  account_number: string;
  sort_order?: number;
}

export interface UpdateOnlinePaymentMethodRequest {
  name?: string;
  account_name?: string;
  account_number?: string;
  active?: boolean;
  sort_order?: number;
}

export function fetchActivePaymentMethods(): Promise<ApiOnlinePaymentMethod[]> {
  return request('/payment-methods');
}

export function fetchAllPaymentMethods(): Promise<ApiOnlinePaymentMethod[]> {
  return request('/payment-methods/all');
}

export function createPaymentMethod(body: CreateOnlinePaymentMethodRequest): Promise<ApiOnlinePaymentMethod> {
  return request('/payment-methods', { method: 'POST', body: JSON.stringify(body) });
}

export function updatePaymentMethod(
  id: string,
  body: UpdateOnlinePaymentMethodRequest
): Promise<ApiOnlinePaymentMethod> {
  return request(`/payment-methods/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deletePaymentMethod(id: string): Promise<{ status: string }> {
  return request(`/payment-methods/${id}`, { method: 'DELETE' });
}

export function uploadPaymentMethodQrCode(id: string, file: File): Promise<ApiOnlinePaymentMethod> {
  const formData = new FormData();
  formData.append('file', file);
  return requestMultipart(`/payment-methods/${id}/qr-code`, formData);
}

export type ReservationStatus = 'pending' | 'confirmed' | 'declined' | 'cancelled';

export interface ApiReservationItemAddon {
  addon_id: string;
  addon_name: string | null;
  quantity: number;
}

export interface ApiReservationItem {
  id: string;
  product_size_id: string;
  product_name: string | null;
  quantity: number;
  held_ingredients: string[];
  notes: string | null;
  addons: ApiReservationItemAddon[];
}

export interface ApiReservation {
  id: string;
  reservation_number: number;
  // Nullable as of the reservation-ticket-workflow feature: a reservation no
  // longer locks a table at booking time -- table_id stays null until a
  // cashier places the ticket (see placeReservation below).
  table_id: string | null;
  table_label: string | null;
  pos_table_number: number | null;
  party_size: number;
  reservation_date: string;
  start_time: string;
  end_time: string;
  status: ReservationStatus;
  customer_name: string;
  customer_phone: string;
  customer_note: string | null;
  declined_reason: string | null;
  placed_at: string | null;
  placed_by: string | null;
  arrived_at: string | null;
  has_advance_order: boolean;
  advance_order_fired_at: string | null;
  seated_at: string | null;
  transaction_id: string | null;
  created_at: string;
  overrides: { reason: string; created_at: string; overridden_by: string | null }[];
  advance_order_items: ApiReservationItem[];
}

export function fetchReservations(status?: ReservationStatus, date?: string): Promise<ApiReservation[]> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (date) params.set('date', date);
  const query = params.toString();
  return request(`/reservations${query ? `?${query}` : ''}`);
}

export function confirmReservation(id: string): Promise<ApiReservation> {
  return request(`/reservations/${id}/confirm`, { method: 'POST' });
}

export function declineReservation(id: string, reason: string): Promise<ApiReservation> {
  return request(`/reservations/${id}/decline`, { method: 'POST', body: JSON.stringify({ reason }) });
}

export function cancelReservation(id: string): Promise<ApiReservation> {
  return request(`/reservations/${id}/cancel`, { method: 'POST' });
}

export function seatReservation(id: string): Promise<ApiReservation> {
  return request(`/reservations/${id}/seat`, { method: 'POST' });
}

export function unseatReservation(id: string): Promise<ApiReservation> {
  return request(`/reservations/${id}/unseat`, { method: 'POST' });
}

/** Cashier's "Place Reservation" action -- pins a confirmed, still-unplaced
 * ticket onto a real table. Does not open a POS order. */
export function placeReservation(id: string, tableId: string): Promise<ApiReservation> {
  return request(`/reservations/${id}/place`, { method: 'POST', body: JSON.stringify({ table_id: tableId }) });
}

/** Cashier's "Guest has arrived" action -- a pure status stamp, separate
 * from creating/touching any transaction. */
export function arriveReservation(id: string): Promise<ApiReservation> {
  return request(`/reservations/${id}/arrive`, { method: 'POST' });
}

/** Converts any placed reservation's staged advance order into a real
 * transaction once within the kitchen lead window of its start_time. No
 * server-side cron on this plan -- polled from the Floor Plan on the same
 * interval it already polls tables/transactions/reservations on. */
export function fireAdvanceOrders(): Promise<{
  fired: string[];
  skipped: { id: string; reason: string }[];
  checked: number;
}> {
  return request('/reservations/fire-advance-orders');
}

// ---------------------------------------------------------------------------
// Customer Reviews (public submission on Landing Page -> this moderation queue)
// ---------------------------------------------------------------------------

export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export interface ApiReview {
  id: string;
  is_anonymous: boolean;
  customer_name: string | null;
  rating: number;
  body: string;
  status: ReviewStatus;
  rejected_reason: string | null;
  decided_by: string | null;
  decided_at: string | null;
  photo_url: string | null;
  show_on_website: boolean;
  created_at: string;
}

export function fetchReviews(status?: ReviewStatus): Promise<ApiReview[]> {
  return request(`/reviews${status ? `?status=${status}` : ''}`);
}

export function approveReview(id: string): Promise<ApiReview> {
  return request(`/reviews/${id}/approve`, { method: 'POST' });
}

export function rejectReview(id: string, reason: string): Promise<ApiReview> {
  return request(`/reviews/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
}

export function setReviewOnWebsite(id: string, show: boolean): Promise<ApiReview> {
  return request(`/reviews/${id}/website`, { method: 'POST', body: JSON.stringify({ show }) });
}

// ---------------------------------------------------------------------------
// Inquiries (Landing Page Contact + Catering forms -> this inbox)
// ---------------------------------------------------------------------------

export type InquiryKind = 'contact' | 'catering';
export type InquiryStatus = 'new' | 'handled';

export interface ApiInquiry {
  id: string;
  kind: InquiryKind;
  name: string;
  email: string;
  phone: string | null;
  message: string;
  event_date: string | null;
  guest_count: number | null;
  status: InquiryStatus;
  handled_by: string | null;
  handled_at: string | null;
  created_at: string;
}

export function fetchInquiries(filters?: { status?: InquiryStatus; kind?: InquiryKind }): Promise<ApiInquiry[]> {
  const params = new URLSearchParams();
  if (filters?.status) params.set('status', filters.status);
  if (filters?.kind) params.set('kind', filters.kind);
  const qs = params.toString();
  return request(`/inquiries${qs ? `?${qs}` : ''}`);
}

export function updateInquiry(id: string, status: InquiryStatus): Promise<ApiInquiry> {
  return request(`/inquiries/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
}

// ---------------------------------------------------------------------------
// Job applicants ("Join Our Crew" careers form -> this inbox)
// ---------------------------------------------------------------------------

export type ApplicantStatus = 'new' | 'reviewed' | 'contacted' | 'rejected' | 'hired';

export interface ApiApplicant {
  id: string;
  full_name: string;
  phone: string;
  email: string;
  position_interest: string | null;
  message: string | null;
  resume_photo_url: string | null;
  status: ApplicantStatus;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

export function fetchApplicants(status?: ApplicantStatus): Promise<ApiApplicant[]> {
  return request(`/applicants${status ? `?status=${status}` : ''}`);
}

export function updateApplicant(id: string, status: ApplicantStatus): Promise<ApiApplicant> {
  return request(`/applicants/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
}

// ---------------------------------------------------------------------------
// Kitchen printer bridge status (kitchen-print-bridge's heartbeat -> this)
// ---------------------------------------------------------------------------

export interface KitchenPrinterStatus {
  last_heartbeat_at: string | null;
  last_print_at: string | null;
  last_print_order_number: number | null;
  last_error: string | null;
  last_error_at: string | null;
}

export function fetchKitchenPrinterStatus(): Promise<KitchenPrinterStatus> {
  return request('/kitchen-printer/status');
}

/** Reported by a kitchen tablet printing through RawBT (Kitchen Display),
 * the same endpoint kitchen-print-bridge reports to. */
export function postKitchenPrinterHeartbeat(body: {
  status: 'ok' | 'error';
  printed_order_number?: number | null;
  error_message?: string | null;
}): Promise<KitchenPrinterStatus> {
  return request('/kitchen-printer/heartbeat', { method: 'POST', body: JSON.stringify(body) });
}

// ---------------------------------------------------------------------------
// Cash register expenses
// ---------------------------------------------------------------------------

export interface ApiCashExpense {
  id: string;
  description: string;
  amount: number;
  business_date: string;
  recorded_by: string;
  recorded_by_name: string | null;
  created_at: string;
}

export function fetchCashExpenses(businessDate?: string): Promise<ApiCashExpense[]> {
  return request(`/cash-expenses${businessDate ? `?business_date=${encodeURIComponent(businessDate)}` : ''}`);
}

export function fetchCashExpenseReport(dateFrom: string, dateBefore: string): Promise<ApiCashExpense[]> {
  const params = new URLSearchParams({ date_from: dateFrom, date_before: dateBefore });
  return request(`/cash-expenses/report?${params}`);
}

export function createCashExpense(body: { description: string; amount: number }): Promise<ApiCashExpense> {
  return request('/cash-expenses', { method: 'POST', body: JSON.stringify(body) });
}

// ---- Executive override key and permanent order erase (migration 0076) ----

export function fetchOverrideKeyStatus(): Promise<{ is_set: boolean }> {
  return request('/profiles/me/override-key');
}

export function setOverrideKey(body: { employee_number: string; pin: string; new_key: string }): Promise<{ is_set: boolean }> {
  return request('/profiles/me/override-key', { method: 'POST', body: JSON.stringify(body) });
}

/** Permanently erases an order (executives only, with their override key). Its stock is returned. */
export function eraseTransaction(id: string, body: { override_key: string; reason: string }): Promise<{ id: string; erased: boolean }> {
  return request(`/transactions/${id}/erase`, { method: 'POST', body: JSON.stringify(body) });
}

/** Executive: permanently delete an online order and its kitchen ticket. */
export function eraseOnlineOrder(id: string, body: { override_key: string; reason: string }): Promise<{ id: string; erased: boolean }> {
  return request(`/digital-orders/${id}/erase`, { method: 'POST', body: JSON.stringify(body) });
}

// ---- Events on the website (migration 0078) ----

export interface ApiEvent {
  id: string;
  title: string;
  description: string;
  location: string;
  starts_at: string;
  ends_at: string | null;
  price_label: string | null;
  image_url: string | null;
  listed: boolean;
  signups_open: boolean;
  slots_full: boolean;
  created_at: string;
  updated_at: string;
  signup_count: number;
  slots_taken: number;
  new_signups: number;
}

export interface EventPayload {
  title: string;
  description: string;
  location: string;
  starts_at: string;
  ends_at: string | null;
  price_label: string | null;
  listed?: boolean;
  signups_open?: boolean;
  slots_full?: boolean;
}

export type EventSignupStatus = 'new' | 'confirmed' | 'cancelled';

export interface ApiEventSignup {
  id: string;
  event_id: string;
  name: string;
  phone: string;
  email: string | null;
  slots: number;
  notes: string | null;
  status: EventSignupStatus;
  created_at: string;
}

export function fetchEvents(): Promise<ApiEvent[]> {
  return request('/events');
}

export function createEvent(body: EventPayload): Promise<ApiEvent> {
  return request('/events', { method: 'POST', body: JSON.stringify(body) });
}

export function updateEvent(id: string, body: Partial<EventPayload>): Promise<ApiEvent> {
  return request(`/events/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteEvent(id: string): Promise<{ id: string; deleted: boolean }> {
  return request(`/events/${id}`, { method: 'DELETE' });
}

export function uploadEventImage(id: string, file: File): Promise<ApiEvent> {
  const formData = new FormData();
  formData.append('file', file);
  return requestMultipart(`/events/${id}/image`, formData);
}

export function fetchEventSignups(eventId: string): Promise<ApiEventSignup[]> {
  return request(`/events/${eventId}/signups`);
}

export function updateEventSignupStatus(id: string, status: EventSignupStatus): Promise<ApiEventSignup> {
  return request(`/event-signups/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
}

export function fetchNewEventSignupCount(): Promise<{ count: number }> {
  return request('/events/new-signups');
}
