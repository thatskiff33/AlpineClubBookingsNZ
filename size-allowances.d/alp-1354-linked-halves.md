# File-size allowances for ALP-1354 (the two halves of a split booking share an adult)

file: src/lib/bed-allocation-lifecycle.ts
lines: 1630
reason: placing the linked half once calls this file's private
  `autoAllocateMissingBedNights`, under the locks this file's entry point has
  asserted, and both new helpers read its allocatable statuses; a separate module
  would have to import this one back. A quarter of the growth is the query's select.

file: src/components/admin/booking-bed-allocation-panel.tsx
lines: 1132
reason: one optional payload field, one row field and one line of text beside the
  guest's own counts; the wording is its own module.

function: src/lib/bed-allocation-lifecycle.ts#autoAllocateMissingBedNights
lines: 758
reason: the party columns in its two selects and the three fields handed to the
  planner; working the parties out is its own function.

function: src/lib/bed-allocation.ts#buildFirstFitBedAllocationPlan
lines: 370
reason: one more index in the planner state this function builds.

function: src/components/admin/booking-bed-allocation-panel.tsx#BookingBedAllocationPanel
lines: 852
reason: the reason is set while the guest rows are built and shown inside a row.
