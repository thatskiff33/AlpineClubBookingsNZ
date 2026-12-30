import { useClubFormat } from "@/components/club-format-provider";
import { describeSupervisionNights } from "@/lib/adult-supervision";
import { cn } from "@/lib/utils";

/** Each child with nights no agreed adult covers (`INV-HOST-054`), as every screen lists them. */
export function UncoveredNightsList({
  childNights,
  className,
}: {
  childNights: ReadonlyArray<{ name: string; nights: readonly string[] }>;
  className?: string;
}) {
  const format = useClubFormat();
  return (
    <ul className={cn("list-disc space-y-1 pl-5", className)}>
      {childNights.map((child, index) => (
        <li key={`${index}-${child.name}`}>
          {child.name}: {describeSupervisionNights(child.nights, format)}
        </li>
      ))}
    </ul>
  );
}
