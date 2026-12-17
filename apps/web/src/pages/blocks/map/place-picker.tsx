import { Select } from "../../../shell/page";
import { EVERYWHERE, type Place } from "./place";

export function PlacePicker({
  places,
  counts,
  hasPoints,
  value,
  onPlace,
}: {
  places: readonly Place[];
  counts: readonly number[];
  hasPoints: boolean;
  value: string;
  onPlace: (name: string) => void;
}) {
  return (
    <Select
      aria-label="City"
      className="min-w-0 max-w-full"
      value={value}
      onChange={(event) => {
        onPlace(event.target.value);
      }}
    >
      {places.map(({ name }, index) => (
        <option
          key={name}
          value={name}
          disabled={hasPoints && counts[index] === 0}
        >
          {name}
        </option>
      ))}
      <option value={EVERYWHERE}>Everywhere</option>
    </Select>
  );
}
