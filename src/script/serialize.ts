import type { CodedValue } from "../common/code-system.js";
import type { DecimalValue } from "../common/decimal.js";
import { NcpdpScriptBuildError, SCRIPT_BUILD_CODES } from "../common/errors.js";
import { sourceOf } from "../common/source.js";
import type { ScriptHeader } from "./header.js";
import type {
  LifecycleRequest,
  LifecycleResponse,
  ResponseOutcome,
  ResponseReason,
} from "./lifecycle.js";
import type { ScriptBody, ScriptMessage } from "./message.js";
import type {
  DrugCoded,
  MedicationPrescribed,
  NewRx,
  PartyIdentification,
  Patient,
  Pharmacy,
  Prescriber,
  Quantity,
  ScriptName,
  Strength,
} from "./newrx.js";
import type { ResponseBody } from "./response.js";
import {
  SIG_COMPONENT_NAMES,
  SIG_COMPONENT_SLOTS,
  type SigField,
  type StructuredSig,
} from "./sig.js";

/**
 * A minimal XML node: a tag with either child elements or leaf text (never both),
 * plus optional attributes. The {@link render} walk turns a tree of these into a
 * spec-clean XML string. Building an explicit tree (rather than concatenating
 * strings) keeps escaping centralized and the structure auditable.
 */
interface XmlNode {
  readonly tag: string;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly text?: string;
  readonly children?: readonly XmlNode[];
}

/** Escape the five XML text-significant characters for element content. */
function escapeText(value: string): string {
  // A value with nothing to escape (a base64 note) is returned as it came, never copied. Three
  // single-character searches are faster than one character-class scan over a large value.
  if (!value.includes("&") && !value.includes("<") && !value.includes(">")) return value;
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escape an attribute value (text escapes plus the double quote). */
function escapeAttr(value: string): string {
  return escapeText(value).replace(/"/g, "&quot;");
}

function renderAttrs(attrs: Readonly<Record<string, string>> | undefined): string {
  if (attrs === undefined) return "";
  return Object.entries(attrs)
    .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
    .join("");
}

/** Render an {@link XmlNode} tree to an indented, spec-clean XML string. */
/**
 * Write `node` into `out` as pieces, joined once by the caller: a large text value
 * is copied into the document once, not once for every element around it.
 */
function render(node: XmlNode, indent: string, out: string[]): void {
  out.push(indent, "<", node.tag, renderAttrs(node.attrs));
  if (node.children !== undefined && node.children.length > 0) {
    out.push(">\n");
    const inner = `${indent}  `;
    for (let i = 0; i < node.children.length; i++) {
      if (i > 0) out.push("\n");
      render(node.children[i] as XmlNode, inner, out);
    }
    out.push("\n", indent, "</", node.tag, ">");
    return;
  }
  if (node.text !== undefined) {
    out.push(">", escapeText(node.text), "</", node.tag, ">");
    return;
  }
  out.push("/>");
}

/** A leaf element with text, or `undefined` when the value is absent. */
function leaf(tag: string, value: string | undefined): XmlNode | undefined {
  return value === undefined ? undefined : { tag, text: value };
}

/** A container element with the given children (undefined entries dropped). */
function container(
  tag: string,
  children: readonly (XmlNode | undefined)[],
  attrs?: Readonly<Record<string, string>>,
): XmlNode | undefined {
  const kept = children.filter((c): c is XmlNode => c !== undefined);
  if (kept.length === 0 && attrs === undefined) return undefined;
  /* v8 ignore next -- no caller in this file passes attrs, so the attrs form is never built */
  const node: XmlNode =
    attrs === undefined ? { tag, children: kept } : { tag, attrs, children: kept };
  return node;
}

function decimalLeaf(tag: string, value: DecimalValue | undefined): XmlNode | undefined {
  return value === undefined ? undefined : { tag, text: value.source };
}

/** Serialize a {@link CodedValue} as `<tag Qualifier="…">value</tag>` (qualifier dropped when empty). */
function codedAttrLeaf(tag: string, coded: CodedValue | undefined): XmlNode | undefined {
  if (coded === undefined) return undefined;
  if (coded.qualifier === "") return { tag, text: coded.value };
  return { tag, attrs: { Qualifier: coded.qualifier }, text: coded.value };
}

function nameNode(name: ScriptName | undefined): XmlNode | undefined {
  if (name === undefined) return undefined;
  return container("Name", [
    leaf("LastName", name.lastName),
    leaf("FirstName", name.firstName),
    leaf("MiddleName", name.middleName),
  ]);
}

function identificationNode(id: PartyIdentification | undefined): XmlNode | undefined {
  if (id === undefined) return undefined;
  return container("Identification", [
    leaf("NPI", id.npi),
    leaf("DEANumber", id.deaNumber),
    leaf("NCPDPID", id.ncpdpId),
  ]);
}

function patientNode(patient: Patient | undefined): XmlNode | undefined {
  if (patient === undefined) return undefined;
  return container("Patient", [
    nameNode(patient.name),
    leaf("Gender", patient.gender),
    leaf("DateOfBirth", patient.dateOfBirth),
  ]);
}

function pharmacyNode(pharmacy: Pharmacy | undefined): XmlNode | undefined {
  if (pharmacy === undefined) return undefined;
  return container("Pharmacy", [
    leaf("BusinessName", pharmacy.businessName),
    identificationNode(pharmacy.identification),
  ]);
}

function prescriberNode(prescriber: Prescriber | undefined): XmlNode | undefined {
  if (prescriber === undefined) return undefined;
  return container("Prescriber", [
    nameNode(prescriber.name),
    identificationNode(prescriber.identification),
  ]);
}

function drugCodedNode(coded: DrugCoded | undefined): XmlNode | undefined {
  if (coded === undefined) return undefined;
  const dbCode =
    coded.drugDbCode === undefined
      ? undefined
      : container("DrugDBCode", [
          leaf("Code", coded.drugDbCode.value),
          coded.drugDbCode.qualifier === ""
            ? undefined
            : leaf("Qualifier", coded.drugDbCode.qualifier),
        ]);
  return container("DrugCoded", [codedAttrLeaf("ProductCode", coded.productCode), dbCode]);
}

function strengthNode(strength: Strength | undefined): XmlNode | undefined {
  if (strength === undefined) return undefined;
  return container("Strength", [
    leaf("StrengthValue", strength.value),
    leaf("StrengthForm", strength.form),
    leaf("StrengthUnitOfMeasure", strength.unitOfMeasure),
  ]);
}

function quantityNode(quantity: Quantity | undefined): XmlNode | undefined {
  if (quantity === undefined) return undefined;
  return container("Quantity", [
    decimalLeaf("Value", quantity.value),
    leaf("CodeListQualifier", quantity.codeListQualifier),
    leaf("QuantityUnitOfMeasure", quantity.unitOfMeasure),
  ]);
}

/** Serialize one {@link SigField}, or `undefined` when the field is absent. */
function sigFieldNode(tag: string, field: SigField): XmlNode | undefined {
  if (field.provenance === "absent") return undefined;
  if (field.provenance === "coded" && field.code !== undefined) {
    return container(tag, [
      leaf("Code", field.code.value),
      field.code.qualifier === "" ? undefined : leaf("Qualifier", field.code.qualifier),
      leaf("Text", field.text),
    ]);
  }
  return leaf(tag, field.text);
}

function sigNode(sig: StructuredSig): XmlNode {
  const children: (XmlNode | undefined)[] = [leaf("SigText", sig.sigText)];
  for (const slot of SIG_COMPONENT_SLOTS) {
    // The emitted tag is the component's recognized name, so what this
    // serializer writes is exactly what this parser reads back: the canonical
    // form stays stable across a parse/emit cycle. A slot with no recognized
    // name is skipped rather than emitted under a name the library cannot
    // ground, which would produce output this parser could not re-read. Such a
    // slot can only ever be "absent" anyway, since `extractStructuredSig` is
    // the only producer of a StructuredSig and it has no name to match.
    const tag = SIG_COMPONENT_NAMES[slot][0];
    if (tag === undefined) continue;
    children.push(sigFieldNode(tag, sig[slot]));
  }
  return { tag: "Sig", children: children.filter((c): c is XmlNode => c !== undefined) };
}

function medicationNode(med: MedicationPrescribed | undefined): XmlNode | undefined {
  if (med === undefined) return undefined;
  // `<Sig>` carries SigText when a structured sig is present; otherwise a bare
  // `<SigText>` reproduces the free-text-only shape the parser read.
  const sigChildren: (XmlNode | undefined)[] =
    med.sig !== undefined ? [sigNode(med.sig)] : [leaf("SigText", med.sigText)];
  return container("MedicationPrescribed", [
    leaf("DrugDescription", med.description),
    drugCodedNode(med.coded),
    strengthNode(med.strength),
    quantityNode(med.quantity),
    decimalLeaf("DaysSupply", med.daysSupply),
    leaf("Substitutions", med.substitutions),
    leaf("NumberOfRefills", med.numberOfRefills),
    leaf("WrittenDate", med.writtenDate),
    leaf("Directions", med.directions),
    ...sigChildren,
    leaf("Note", med.note),
  ]);
}

function newRxNode(body: NewRx): XmlNode {
  return (
    container("NewRx", [
      patientNode(body.patient),
      pharmacyNode(body.pharmacy),
      prescriberNode(body.prescriber),
      medicationNode(body.medication),
    ]) ?? { tag: "NewRx", children: [] }
  );
}

function lifecycleRequestNode(body: LifecycleRequest): XmlNode {
  return (
    container(body.kind, [
      leaf("RequestReferenceNumber", body.requestReferenceNumber),
      patientNode(body.patient),
      pharmacyNode(body.pharmacy),
      prescriberNode(body.prescriber),
      medicationNode(body.medicationPrescribed),
    ]) ?? { tag: body.kind, children: [] }
  );
}

/** Element name carrying each lifecycle outcome; `unknown` has no element. */
const OUTCOME_TAGS: Record<ResponseOutcome, string | undefined> = {
  denied: "Denied",
  deniedNewToFollow: "DenyNewToFollow",
  approvedWithChanges: "ApprovedWithChanges",
  approved: "Approved",
  validated: "Validated",
  replace: "Replace",
  unknown: undefined,
};

function reasonChildren(reason: ResponseReason | undefined): (XmlNode | undefined)[] {
  if (reason === undefined) return [];
  return [
    leaf("ReasonCode", reason.code),
    leaf("ReferenceNumber", reason.referenceNumber),
    leaf("DenialReason", reason.denialReason),
    leaf("Note", reason.note),
  ];
}

function lifecycleResponseNode(body: LifecycleResponse): XmlNode {
  const outcomeTag = OUTCOME_TAGS[body.outcome];
  const outcomeNode =
    outcomeTag === undefined
      ? undefined
      : (container(outcomeTag, reasonChildren(body.reason)) ?? { tag: outcomeTag, children: [] });
  const responseNode: XmlNode = {
    tag: "Response",
    children: outcomeNode === undefined ? [] : [outcomeNode],
  };
  return {
    tag: body.kind,
    children: [
      leaf("RequestReferenceNumber", body.requestReferenceNumber),
      responseNode,
      medicationNode(body.medicationPrescribed),
    ].filter((c): c is XmlNode => c !== undefined),
  };
}

function responseNode(body: ResponseBody): XmlNode {
  return (
    container(body.kind, [
      leaf("Code", body.code),
      leaf("DescriptionCode", body.descriptionCode),
      leaf("Description", body.description),
    ]) ?? { tag: body.kind, children: [] }
  );
}

function bodyNode(body: ScriptBody): XmlNode {
  switch (body.kind) {
    case "NewRx":
      return newRxNode(body);
    case "RxRenewalRequest":
    case "RxChangeRequest":
    case "CancelRx":
      return lifecycleRequestNode(body);
    case "RxRenewalResponse":
    case "RxChangeResponse":
    case "CancelRxResponse":
      return lifecycleResponseNode(body);
    case "Status":
    case "Error":
    case "Verify":
      return responseNode(body);
    case "unsupported":
      // Nothing under an unmodeled transaction is modeled, so the only document
      // this could write is one whose transaction body has been deleted: a
      // well-formed, re-parseable lie. Emit refuses instead, on the one path
      // every unmodeled body reaches (named from the closed vocabulary or not,
      // and including a message that carried no <Body> at all). The fixed
      // placeholder tag this used to emit is gone deliberately: a placeholder is
      // what made two different unrecognized transactions emit as the same
      // bytes, and stabilising that collision was the defect, not the remedy.
      throw new NcpdpScriptBuildError(
        SCRIPT_BUILD_CODES.NCPDP_SCRIPT_BUILD_UNSUPPORTED_TRANSACTION,
      );
  }
}

function headerNode(header: ScriptHeader): XmlNode | undefined {
  return container("Header", [
    leaf("To", header.to),
    leaf("From", header.from),
    leaf("MessageID", header.messageId),
    leaf("RelatesToMessageID", header.relatesToMessageId),
    leaf("SentTime", header.sentTime),
    leaf("PrescriberOrderNumber", header.prescriberOrderNumber),
  ]);
}

/**
 * Options for {@link serializeScript}. Every field is optional, and
 * `serializeScript(m)` is the faithful emit.
 */
export interface SerializeScriptOptions {
  /**
   * Write the canonical form even for a message {@link "./parse".parseScript}
   * returned, in place of the text it was read from: only the modeled fields,
   * with namespace prefixes and flattened wrappers dropped and indentation
   * normalized. Defaults to `false`.
   */
  readonly normalize?: boolean;
}

/**
 * Serialize a {@link ScriptMessage} to NCPDP SCRIPT XML. It never warns.
 *
 * **Faithful by default.** A message {@link "./parse".parseScript} returned
 * serializes to the text it was read from, character for character: every
 * element, attribute, namespace prefix and byte of whitespace the parser does not
 * model comes back as it arrived, and so does a transaction this library does
 * not model. Only that very object does: a message built with
 * `new ScriptMessage`, by a builder, or rebuilt from a parsed one with an edited
 * field carries no read text and is written in canonical form.
 *
 * **Canonical form**, for any other message or with `normalize: true`: only the
 * **modeled** fields are emitted, since SCRIPT is a lossy structural read.
 * Namespace prefixes and wrapper elements the parser flattens (e.g.
 * `<HumanPatient>`) are dropped, and indentation is normalized. Canonical emit is
 * idempotent: with `n = { normalize: true }`,
 * `serialize(parse(serialize(m, n)), n)` equals `serialize(m, n)`. Values are
 * XML-escaped; because the XXE-safe loader does not resolve entities, a value
 * carrying a raw `<`, `>`, or `&` survives only when it was entity-free to begin
 * with (the synthetic corpus is).
 *
 * When the canonical form is written for a message whose body is a transaction
 * this library does not model (`message.body.kind === "unsupported"`), emit is
 * **refused**: nothing under such a transaction is modeled, so any document
 * written for it would be a well-formed one with the transaction body deleted.
 *
 * @param message - A message from {@link "./parse".parseScript}, a builder, or `new ScriptMessage`.
 * @param options - Optional {@link SerializeScriptOptions}.
 * @returns The SCRIPT XML string: the text read, or the canonical form.
 * @throws {NcpdpScriptBuildError} with
 *   {@link "../common/errors".SCRIPT_BUILD_CODES.NCPDP_SCRIPT_BUILD_UNSUPPORTED_TRANSACTION} when
 *   the canonical form is written and the body is a transaction this library does
 *   not model. No string is returned.
 *
 * @example
 * ```ts
 * import { parseScript, serializeScript } from "@cosyte/ncpdp/script";
 * serializeScript(parseScript(raw)) === raw; // true: what was read
 * serializeScript(parseScript(raw), { normalize: true }); // the canonical form
 * ```
 */
export function serializeScript(
  message: ScriptMessage,
  options: SerializeScriptOptions = {},
): string {
  if (options.normalize !== true) {
    const source = sourceOf(message);
    if (source !== undefined) return source;
  }
  const version = message.header.version;
  const attrs = version === undefined ? undefined : { version };
  const children = [
    headerNode(message.header),
    { tag: "Body", children: [bodyNode(message.body)] },
  ];
  const root: XmlNode = {
    tag: "Message",
    ...(attrs === undefined ? {} : { attrs }),
    children: children.filter((c): c is XmlNode => c !== undefined),
  };
  const out: string[] = [];
  render(root, "", out);
  return out.join("");
}
