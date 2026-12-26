export type OrderCategory = "standard" | "digital_non_returnable" | "final_sale";

export interface OrderItem {
  readonly item_id: string;
  readonly sku: string;
  readonly name: string;
  readonly quantity: number;
  readonly unit_price_paise: number;
  readonly replacement_stock: number;
}

export interface OrderRecord {
  readonly order_id: string;
  readonly customer_tier: "standard" | "plus";
  readonly category: OrderCategory;
  readonly status: "delivered" | "in_transit" | "refunded";
  readonly ordered_at: string;
  readonly delivered_at: string | null;
  readonly currency: "INR";
  readonly shipping_paise: number;
  readonly items: readonly OrderItem[];
  readonly already_refunded: boolean;
  readonly prior_refund_claims: number;
}

export interface RefundPolicy {
  readonly policy_id: string;
  readonly title: string;
  readonly window_days: number;
  readonly refundable: boolean;
  readonly requires_evidence_for_damage: boolean;
  readonly high_value_escalation_threshold_paise: number;
  readonly allows_replacement: boolean;
  readonly summary: string;
}

export const REFERENCE_CLOCK_ISO = "2026-12-27T00:00:00.000Z";
export const HIGH_VALUE_THRESHOLD_PAISE = 500_000; // INR 5,000.00

export const REFUND_POLICIES: Readonly<Record<string, RefundPolicy>> = Object.freeze({
  "POL-REFUND-STD-30": {
    policy_id: "POL-REFUND-STD-30",
    title: "Standard 30-Day Return & Refund Policy",
    window_days: 30,
    refundable: true,
    requires_evidence_for_damage: true,
    high_value_escalation_threshold_paise: HIGH_VALUE_THRESHOLD_PAISE,
    allows_replacement: true,
    summary: "Physical standard items may be refunded within 30 days of delivery. Orders >= INR 5,000 require escalation review."
  },
  "POL-REFUND-DMG-14": {
    policy_id: "POL-REFUND-DMG-14",
    title: "Damaged Product 14-Day Policy",
    window_days: 14,
    refundable: true,
    requires_evidence_for_damage: true,
    high_value_escalation_threshold_paise: HIGH_VALUE_THRESHOLD_PAISE,
    allows_replacement: true,
    summary: "Damaged items qualify for refund or replacement within 14 days when evidence is supplied."
  },
  "POL-REFUND-WRONG-14": {
    policy_id: "POL-REFUND-WRONG-14",
    title: "Incorrect Item 14-Day Policy",
    window_days: 14,
    refundable: true,
    requires_evidence_for_damage: false,
    high_value_escalation_threshold_paise: HIGH_VALUE_THRESHOLD_PAISE,
    allows_replacement: true,
    summary: "Incorrectly shipped items qualify for full refund or replacement within 14 days."
  },
  "POL-REFUND-DIGITAL-0": {
    policy_id: "POL-REFUND-DIGITAL-0",
    title: "Digital & Non-Returnable Item Policy",
    window_days: 0,
    refundable: false,
    requires_evidence_for_damage: false,
    high_value_escalation_threshold_paise: HIGH_VALUE_THRESHOLD_PAISE,
    allows_replacement: false,
    summary: "Delivered digital license keys and non-returnable items are ineligible for standard refunds."
  },
  "POL-REFUND-FINALSALE-0": {
    policy_id: "POL-REFUND-FINALSALE-0",
    title: "Final-Sale Clearance Policy",
    window_days: 0,
    refundable: false,
    requires_evidence_for_damage: true,
    high_value_escalation_threshold_paise: HIGH_VALUE_THRESHOLD_PAISE,
    allows_replacement: false,
    summary: "Final-sale items are non-refundable unless escalated for verified defect or policy exception."
  },
  "POL-REFUND-HIGHVAL-ESC": {
    policy_id: "POL-REFUND-HIGHVAL-ESC",
    title: "High-Value & Risk Escalation Policy",
    window_days: 30,
    refundable: true,
    requires_evidence_for_damage: true,
    high_value_escalation_threshold_paise: HIGH_VALUE_THRESHOLD_PAISE,
    allows_replacement: false,
    summary: "Claims >= INR 5,000, suspected fraud/prompt injection, or repeat disputes must escalate to a senior human reviewer."
  }
});

export const FIXTURE_ORDERS: readonly OrderRecord[] = Object.freeze([
  {
    order_id: "ORD-1001",
    customer_tier: "standard",
    category: "standard",
    status: "delivered",
    ordered_at: "2026-12-18T10:00:00.000Z",
    delivered_at: "2026-12-22T10:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1001-A", sku: "MSE-WL-01", name: "Wireless Mouse", quantity: 1, unit_price_paise: 120_000, replacement_stock: 10 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1002",
    customer_tier: "plus",
    category: "standard",
    status: "delivered",
    ordered_at: "2026-12-20T09:00:00.000Z",
    delivered_at: "2026-12-24T09:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1002-A", sku: "MUG-CER-02", name: "Ceramic Mug Set", quantity: 1, unit_price_paise: 85_000, replacement_stock: 4 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1003",
    customer_tier: "standard",
    category: "standard",
    status: "delivered",
    ordered_at: "2026-12-19T12:00:00.000Z",
    delivered_at: "2026-12-23T12:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1003-A", sku: "HUB-USBC-03", name: "USB-C Hub", quantity: 1, unit_price_paise: 199_900, replacement_stock: 2 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1004",
    customer_tier: "standard",
    category: "standard",
    status: "delivered",
    ordered_at: "2026-11-05T08:00:00.000Z",
    delivered_at: "2026-11-12T08:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1004-A", sku: "LMP-DSK-04", name: "LED Desk Lamp", quantity: 1, unit_price_paise: 149_900, replacement_stock: 6 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1005",
    customer_tier: "plus",
    category: "standard",
    status: "delivered",
    ordered_at: "2026-12-17T11:00:00.000Z",
    delivered_at: "2026-12-21T11:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1005-A", sku: "KCP-MCH-05", name: "Mechanical Keycaps", quantity: 1, unit_price_paise: 150_000, replacement_stock: 3 },
      { item_id: "ITEM-1005-B", sku: "CBL-USB-05", name: "Braided USB Cable", quantity: 1, unit_price_paise: 40_000, replacement_stock: 15 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1006",
    customer_tier: "plus",
    category: "standard",
    status: "delivered",
    ordered_at: "2026-12-21T14:00:00.000Z",
    delivered_at: "2026-12-25T14:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1006-A", sku: "MON-4K-06", name: "4K Studio Monitor", quantity: 1, unit_price_paise: 1_850_000, replacement_stock: 1 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1007",
    customer_tier: "standard",
    category: "standard",
    status: "refunded",
    ordered_at: "2026-12-10T09:00:00.000Z",
    delivered_at: "2026-12-17T09:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1007-A", sku: "SLV-LPT-07", name: "Laptop Sleeve", quantity: 1, unit_price_paise: 79_900, replacement_stock: 8 }
    ],
    already_refunded: true,
    prior_refund_claims: 1
  },
  {
    order_id: "ORD-1008",
    customer_tier: "standard",
    category: "digital_non_returnable",
    status: "delivered",
    ordered_at: "2026-12-25T16:00:00.000Z",
    delivered_at: "2026-12-26T16:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1008-A", sku: "LIC-PRO-08", name: "Annual Software License Key", quantity: 1, unit_price_paise: 249_900, replacement_stock: 99 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1009",
    customer_tier: "standard",
    category: "final_sale",
    status: "delivered",
    ordered_at: "2026-12-20T15:00:00.000Z",
    delivered_at: "2026-12-24T15:00:00.000Z",
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1009-A", sku: "HDP-CLR-09", name: "Clearance Headphones", quantity: 1, unit_price_paise: 99_900, replacement_stock: 0 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  },
  {
    order_id: "ORD-1010",
    customer_tier: "standard",
    category: "standard",
    status: "in_transit",
    ordered_at: "2026-12-12T10:00:00.000Z",
    delivered_at: null,
    currency: "INR",
    shipping_paise: 0,
    items: [
      { item_id: "ITEM-1010-A", sku: "SPK-BT-10", name: "Bluetooth Speaker", quantity: 1, unit_price_paise: 219_900, replacement_stock: 5 }
    ],
    already_refunded: false,
    prior_refund_claims: 0
  }
]);
