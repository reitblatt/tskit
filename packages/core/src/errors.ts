/** A refusal the user can be shown, with the HTTP status the JSON API answers it with. */
export class TsError extends Error {
  override name = 'TsError';
  constructor(
    readonly code: 'invalid' | 'not_found' | 'forbidden' | 'self_report' | 'duplicate' | 'not_appealable' | 'suspended',
    message: string,
    readonly status = code === 'not_found' ? 404 : code === 'duplicate' ? 409 : code === 'forbidden' || code === 'suspended' ? 403 : 400,
  ) {
    super(message);
  }
}
