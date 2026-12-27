- **A credit deduction being corrected in Xero now follows its member through a
  merge (ALP-1206).** If two member records were merged while the app was partway
  through correcting a credit note in Xero, the app carried on under the old
  member. Nothing then stopped another change to the surviving member's credit
  from running at the same moment, and the member's credit notice was filed under
  the record that had gone. The app now checks who holds the credit each time it
  saves a step, and carries on under the surviving member. If you cancel a
  correction at the moment its member is merged away, the app changes nothing and
  asks you to open the other member and cancel it there.
