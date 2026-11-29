/**
 * `@cosyte/ncpdp/telecom`: NCPDP Telecommunication-standard (vD.0) claim parsing.
 * The zero-dependency claim side. Reading: validates the FS/GS/RS
 * control-character framing, decodes the fixed request or response Transaction
 * Header, tokenizes the field-id-keyed variable segments, and lifts the B1/B2/B3
 * request view, the response adjudication (status, pricing, DUR), and the
 * request-side depth (compound, coordination of benefits, DUR, prior
 * authorization). Emitting: serializes a parsed transaction back as it was read
 * (or in canonical form on request) and builds a spec-clean one from scratch. Liberal on parse (quirks become stable-coded
 * warnings with byte-offset context); only structurally unrecoverable input throws
 * a Telecom fatal. Conservative on emit.
 *
 * @packageDocumentation
 * @module @cosyte/ncpdp/telecom
 */
export { parseTelecom, claim, type TelecomParseOptions, type TelecomTransaction } from "./parse.js";
export { serializeTelecom, type TelecomSerializeOptions } from "./serialize.js";
export {
  buildTelecomRequest,
  type TelecomRequestInput,
  type TelecomHeaderInput,
  type TelecomSegmentInput,
  type TelecomFieldInput,
} from "./builder.js";
export {
  decodeResponseHeader,
  RESPONSE_HEADER_MIN_LENGTH,
  type TelecomResponseHeader,
} from "./response-header.js";
export { telecomMoney, type TelecomMoney } from "./money.js";
export {
  responseStatus,
  responsePricing,
  responseDur,
  adjudication,
  collectResponseWarnings,
  RESPONSE_STATUS_MEANINGS,
  DUR_REASON_MEANINGS,
  type Disposition,
  type TelecomRejectCode,
  type TelecomResponseStatus,
  type TelecomPricing,
  type TelecomDurAlert,
  type TelecomAdjudication,
} from "./response.js";
export {
  type TelecomClaim,
  type TelecomProductCode,
  type TelecomQuantity,
  impliedThreeDecimal,
  telecomQuantity,
  claimView,
} from "./claim.js";
export {
  compound,
  collectCompoundWarnings,
  type TelecomCompound,
  type TelecomCompoundIngredient,
} from "./compound.js";
export {
  cobOtherPayments,
  responseCob,
  collectCobWarnings,
  type TelecomOtherPayer,
  type TelecomOtherPayerAmount,
  type TelecomResponseOtherPayer,
} from "./cob.js";
export { requestDur, collectDurWarnings, type TelecomDurRequest } from "./dur.js";
export { priorAuthorization, type TelecomPriorAuthorization } from "./prior-auth.js";
export {
  type TelecomHeader,
  type TelecomVersion,
  D0_HEADER_LENGTH,
  detectVersion,
  decodeD0Header,
  undecodedHeader,
} from "./header.js";
export {
  type TelecomField,
  type TelecomSegment,
  type TelecomDecodedTransaction,
  type TelecomDecodedTransmission,
  FIELD_SEPARATOR,
  GROUP_SEPARATOR,
  SEGMENT_SEPARATOR,
  SEGMENT_NAMES,
  SEGMENT_ID_LENGTH,
  FIELD_NAMES,
  splitWithOffsets,
  tokenizeBody,
  tokenizeTransactions,
  tokenizeTransmission,
  findSegment,
  fieldValue,
  fieldValues,
} from "./tokenize.js";
export {
  SEGMENT_CODE_RANGES,
  SEGMENT_ABSENCES,
  type SegmentGroup,
  type SegmentAbsenceReason,
  type SegmentCodeRange,
  type SegmentAbsence,
} from "./segment-inventory.js";
export { type TelecomPosition, telecomPosition } from "./position.js";
export {
  TELECOM_WARNING_CODES,
  TELECOM_WARNING_MESSAGES,
  type TelecomWarningCode,
  type NcpdpTelecomWarning,
  telecomWarning,
} from "./warnings.js";
export {
  TELECOM_FATAL_CODES,
  TELECOM_FATAL_MESSAGES,
  type TelecomFatalCode,
  NcpdpTelecomParseError,
} from "./errors.js";
export {
  TELECOM_BUILD_CODES,
  TELECOM_BUILD_MESSAGES,
  type TelecomBuildCode,
  NcpdpTelecomBuildError,
} from "./errors.js";
