- **After "The money never arrived", the app now tells you when Xero's answer was
  incomplete (ALP-1202).** The app reads the invoice from Xero again when a refund
  task is closed that way, in case a real payment has already replaced the
  mistake. If Xero answered without saying in full how much had been paid, the app
  rightly decided nothing, but it did not say so. It now asks you to open the
  booking and choose **Sync from Xero now**, as it already did for older tasks
  whose invoice it can't check by itself.
