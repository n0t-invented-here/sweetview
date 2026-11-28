// SWEETVIEW_NATIVE_PATH in an application that uses both packages (review round 1 of the split,
// Z5): both loaders take the one override, in either order of first call. `native-first` makes a
// native call before @n1h/sweetview is imported; `facade-first` imports @n1h/sweetview first.
// Prints one JSON line: what each package's loader settled on, or the error.

const order = process.argv[2];

try {
  let screens = 0;
  if (order === "native-first") {
    const { Screen } = await import("@n1h/sweetview-native");
    screens = Screen.all().length;
  }
  const facade = await import("../../../packages/sweetview/src/binding");
  const { binding: native } = await import("../../../packages/sweetview-native/src/binding");
  const { Screen } = await import("@n1h/sweetview-native");
  screens ||= Screen.all().length;
  const custom = process.env.SWEETVIEW_NATIVE_PATH!;
  console.log(
    JSON.stringify({
      facadeHasWebview: typeof (facade.binding() as { Engine?: unknown }).Engine === "function",
      oneBinding: facade.binding().bindingFile() === native().bindingFile(),
      isTheOverride: facade.binding().bindingFile().toLowerCase() === custom.toLowerCase(),
      screens: screens > 0,
    }),
  );
} catch (err) {
  console.log(JSON.stringify({ error: (err as Error).message }));
}
process.exit(0);
