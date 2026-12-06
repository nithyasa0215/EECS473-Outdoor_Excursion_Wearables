# Local app verification

When creating or updating the Excursion app, run `npm run cap:sync` from `app/` to build and copy the web bundle. Open `app/ios/App/App.xcodeproj` in Xcode, build the `App` scheme for **My Mac**, and launch the resulting app locally. Prefer the Mac because the user does not have access to the app on their phone.
