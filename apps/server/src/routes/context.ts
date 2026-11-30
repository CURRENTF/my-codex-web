export type RunMutationOnce = <T>(
  request: { method: string; url: string },
  clientRequestId: string,
  action: () => Promise<T> | T,
) => Promise<T>;
