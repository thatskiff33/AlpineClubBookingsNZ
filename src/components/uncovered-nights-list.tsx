import { useClubFormat } from "@/components/club-format-provider";
import { describeSupervisionNights } from "@/lib/adult-supervision";
import { cn } from "@/lib/utils";

/** Each child with nights no agreed adult covers (`INV-HOST-054`), as every screen lists them. */
export function UncoveredNightsList({
  childNights,
  className,
  id,
}: {
  childNights: ReadonlyArray<{ name: string; nights: readonly string[] }>;
  /** For the reason box beside it, which names the list in `aria-describedby`. */
  id?: string;
  className?: string;
}) {
  const format = useClubFormat();
  return (
    <ul id={id} className={cn("list-disc space-y-1 pl-5", className)}>
      {childNights.map((child, index) => (
        <li key={`${index}-${child.name}`}>
          {child.name}: {describeSupervisionNights(child.nights, format)}
        </li>
      ))}
    </ul>
  );
}
