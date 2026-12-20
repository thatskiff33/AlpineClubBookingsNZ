export function subscriptionResetMessage(count: number): string {
  return `${count} "Not required" ${count === 1 ? "record was" : "records were"} reset to Not Invoiced.`;
}
