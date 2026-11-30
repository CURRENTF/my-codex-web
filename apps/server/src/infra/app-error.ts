export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string | null,
    message?: string,
    private readonly responseFields?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  toResponse(): Record<string, unknown> {
    if (this.code === null) return { error: this.message, ...this.responseFields };
    return { error: this.code, message: this.message, ...this.responseFields };
  }
}
