import { ActionSheetIOS, Alert, Platform } from "react-native";
import { showRowActions } from "./row-actions";

/**
 * Offer `choices` from the system's own chooser and call `choose` with the one
 * picked. iOS shows its action sheet with a Cancel row. Android has no action
 * sheet (`ActionSheetIOS` throws there), so it shows an alert of the choices,
 * dismissed by tapping outside it: an alert holds three buttons at most, so
 * Cancel is not one of them, and more choices than that go to the app's own
 * sheet, which lists them all.
 */
export function showChoices(title: string, choices: readonly string[], choose: (choice: string) => void): void {
  if (!choices.length) return;
  if (Platform.OS === "ios") {
    const options = [...choices, "Cancel"];
    ActionSheetIOS.showActionSheetWithOptions({ options, cancelButtonIndex: choices.length }, (index) => {
      const choice = choices[index];
      if (choice !== undefined) choose(choice);
    });
    return;
  }
  if (choices.length > 3) {
    showRowActions(title, choices.map((choice, index) => ({ name: `choice-${index}`, label: choice, run: () => choose(choice) })));
    return;
  }
  Alert.alert(title, undefined, choices.map((choice) => ({ text: choice, onPress: () => choose(choice) })), { cancelable: true });
}
