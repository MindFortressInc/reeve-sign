import { isBase64Image } from '@documenso/lib/constants/signatures';
import type { TSignEnvelopeFieldValue } from '@documenso/trpc/server/envelope-router/sign-envelope-field.types';

/**
 * The data sent to the embedding page when a field is signed. `value` is the
 * JSON-serialized field value; `isBase64` is whether the raw value is a PNG
 * data URL, so it is checked before serialization adds the opening quote.
 */
export const getFieldSignedEventData = (fieldId: number, { value: rawValue }: TSignEnvelopeFieldValue) => {
  // Not a truthiness check: the first radio option's value is 0.
  if (rawValue === null || rawValue === undefined) {
    return { fieldId, value: undefined, isBase64: undefined };
  }

  return {
    fieldId,
    value: JSON.stringify(rawValue),
    isBase64: typeof rawValue === 'string' && isBase64Image(rawValue),
  };
};
