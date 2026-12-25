# Lastra

**Portable DICOM viewer for Windows and Mac.** Open the scan CD. Nothing to install.

> **Not a medical device. Not for diagnostic use: viewing and consultation only.**

<p>
  <a href="https://github.com/grtad/lastra/releases/latest"><img alt="Download for Windows and Mac" src="https://img.shields.io/badge/Download_for_Windows_%26_Mac-ff944d?style=for-the-badge&logo=github&logoColor=1a0f06"></a>
  <a href="https://lastra.cc/en/"><img alt="Website: lastra.cc" src="https://img.shields.io/badge/Website-lastra.cc-15171c?style=for-the-badge&labelColor=262a33"></a>
  <a href="https://lastra.cc/"><img alt="Versione italiana" src="https://img.shields.io/badge/Versione_italiana-15171c?style=for-the-badge"></a>
  <a href="https://www.buymeacoffee.com/merut82"><img alt="Buy me a coffee" src="https://img.shields.io/badge/Buy_me_a_coffee-ffdd00?style=for-the-badge&logo=buymeacoffee&logoColor=black"></a>
</p>

![Lastra showing an axial CT slice of the cervical spine, with the list of series on the left](docs/images/v01-stack-1200.webp)

Lastra opens the CDs and DVDs that come with a CT or MRI scan, and lets you scroll through the
series on a Windows PC or a Mac. You copy the folder to the PC and run it: nothing is installed and no
administrator rights are needed. It reads discs with or without a DICOMDIR, and folders copied from
them.

## What it does

- **The disc opens in seconds.** "Open CD" finds the drive by itself and reads the disc's index, the
  DICOMDIR, instead of opening the files one by one. Series appear while the disc is still spinning.
  On two real CDs the full series list was ready in 11.3 s and 15.8 s, against 307.6 s and 318.2 s
  reading the disc file by file.
- **Three planes from one series.** A volumetric series is reconstructed in axial, sagittal and
  coronal planes. Drag the crosshair centre and the planes follow; zoom, pan and window stay the
  same on all three. Slab MIP, from 5 to 50 mm, applies to all three planes at once.
- **Two scans side by side.** Open a second study without closing the first and lay them out 1×2 or
  2×2. "Sync" scrolls series of the same scan together; "Align here" links two different scans from
  the point you choose.
- **Export a study**, whole or by series, to a folder or a USB stick: the original files with their
  DICOMDIR, which open again in other viewers too.
- Screenshot of the whole viewing area with Ctrl+S
- PDF reports stored on the disc, opened in a separate window.
- Level reference lines: a line shows, on the other viewports, the level of the image you are looking at.
- Length and angle measurements, Cobb angle.
- Series with missing images: the three planes are reconstructed from the continuous stretch, if it
  is long enough, and Lastra states how many images it uses.
- Close a single study, while the others stay open just as you left them.

![Axial, sagittal and coronal planes reconstructed from one CT series, with the crosshair linking them](docs/images/v04-mpr-1200.webp)
*Three planes from one series: drag the crosshair centre and the other two planes follow.*

![The same three planes as a 20 mm slab MIP](docs/images/v05-mip-1200.webp)
*Slab MIP of 20 mm on all three planes at once.*

![Two series of the same CT side by side, axial and sagittal](docs/images/v03-confronto-1200.webp)
*Two series side by side; the line on the sagittal shows the level of the axial image.*

The interface is in English and Italian, and follows the language of your system.

## Download and run

Download the file for your system from the [Releases](https://github.com/grtad/lastra/releases) page:
the `.zip` for Windows, the `.dmg` for Mac.

**Windows** (Windows 10 or later, 64-bit)

1. Extract the zip.
2. Copy the folder wherever you like, even to the Desktop or a USB stick.
3. Run `Lastra.exe`.

On first launch Windows SmartScreen may warn that the app is not recognised: this is normal
behaviour for applications downloaded from the internet. Choose "More info", then "Run anyway".

**Mac** (Apple Silicon only, macOS 13 Ventura or later)

1. Open the `.dmg` file.
2. Drag Lastra onto Applications, then eject the disk image.

**Requirements**: at least 8 GB of memory (RAM), 16 GB recommended for very long series such as
thin-slice CT scans with thousands of images; about 350 MB of disk space, plus room for any studies you
export; a screen of at least 1280×768; a CD/DVD drive, even an external USB one, or the disc's folder
already copied to the computer. Three-plane reconstruction needs a graphics card with WebGL2; without it
Lastra shows the series but cannot open the three planes.

## What Lastra writes, and where

On Windows, Lastra writes only inside its own folder (the `data` folder next to `Lastra.exe`, with
the settings, the diagnostic log and the cache of the browser engine it is built on) and wherever you
choose to save a screenshot or export a study. If that folder is read-only, Lastra uses the system's
temporary folder instead, for the log too. The log is designed to contain no patient names or identifiers.

On Mac the same files go in `~/Library/Application Support/Lastra`, as for any Mac app, because
writing inside the app would break its signature.

Lastra goes online only to check for a new version, and only if you allow it. It sends no images, patient
data or usage information. As with any website, the server receives the computer's IP address.
[How to update](https://lastra.cc/en/update-lastra/).

**Exported files contain the patient's data and are not anonymised**: an encrypted USB stick is the
safer choice.

## Intended use

Lastra is for looking at the images of a scan: on the doctor's computer, or at home for the patient
who received the CD. What the images show is for the doctor to explain.

Doctors may use it in their work, paid or not, to take a first look at the images a patient brings
together with the report, to show and explain them to the patient, for medico-legal assessments and
for teaching.

Lastra is a personal, free work under a non-commercial licence. It is not a medical device, is not
CE-marked as one, and must not be used for diagnostic or therapeutic decisions, its reconstructions
and measurements included: for those, the original images and reports, read with software intended
for that purpose, are what count.

## Feedback and suggestions

A disc that will not open, a missing feature, a bug: write to **contact@lastra.cc**, or open
the "i" button in the toolbar: clicking the address there prepares the email for you to check and send.

Do not send images, reports or patient data, not even anonymised. Describe the problem in words; if
useful, attach the diagnostic log: on Windows it is in the `data/diagnostica` folder next to
`Lastra.exe`, on Mac in `~/Library/Application Support/Lastra/diagnostica`. The log is designed to
contain no patient names or identifiers, but it does contain technical details: the descriptions of
the series and the names of the folders and files inside the disc, which some discs take from the
patient. Open both files (`.log` and `.csv`) and have a look before sending them; the "i" button in
the toolbar opens the folder.

I read every report, but cannot promise replies or timescales.

Code contributions (pull requests) are not accepted for now.

## Image credits

The screenshots on this page come from a public study, never from patients' CDs: CT of the cervical
spine, subject AP-LCEW, from the collection

> The Research for Precision Oncology Program and the Applied Proteogenomics Organizational Learning
> and Outcomes (APOLLO) Research Network. (2024). VA Research Precision Oncology Program – APOLLO
> (VAREPOP-APOLLO) (Version 3) [dataset]. The Cancer Imaging Archive. https://doi.org/10.7937/ghkn-md15

Data used in these images were generated by the Veterans Health Administration's Research for
Precision Oncology Program and the Applied Proteogenomics Organizational Learning and Outcomes
(APOLLO) Research Network. Data obtained through the NCI Imaging Data Commons: Fedorov A. et al.
(2023), RadioGraphics 43(12), https://doi.org/10.1148/rg.230180.

Licence [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Changes: bone window, sagittal and
coronal reconstructions, maximum intensity projection and screenshots of Lastra; patient name and study
description replaced with placeholder text. Neither TCIA nor the programmes named have reviewed or
endorsed Lastra.

## Licence

Lastra is released under the [PolyForm Noncommercial License 1.0.0](LICENSE.md) together with the
[Lastra Additional Terms](ADDITIONAL-TERMS.md), which prevail where they differ. In short, and the
licence texts are what count:

- you may use, copy and share Lastra, and modify it, for any **noncommercial purpose**;
- public bodies and not-for-profit organizations (charities, schools and universities, research,
  health and public safety bodies, government institutions) may use it whatever their funding;
- doctors and professional practices may use it in their work, paid or not, but only for a first
  look at the images with the report, explaining images to patients, medico-legal assessments and
  teaching; private for-profit health providers within the same limits;
- **no one** may use it as the basis for a diagnostic or therapeutic decision;
- modified versions must use a different name and keep the intended-use terms;
- any other commercial use needs a separate written licence: contact@lastra.cc;
- Lastra comes as is, without any warranty;
- Italian law applies; the courts of Rome have jurisdiction, without prejudice to consumer rights.

Future versions of Lastra may be released under a different licence.

Lastra is built on third-party open-source software (Electron, Cornerstone3D, dcmjs, vtk.js and the
image codecs), each under its own licence: see `THIRD-PARTY-NOTICES.txt`, included in
both downloads.

## Support the project

If Lastra is useful to you, you can [buy me a coffee](https://www.buymeacoffee.com/merut82).
Donations are voluntary and give no right to support or priority.

## Building from source

Requires Node.js 24 or later, with npm. The packaging scripts need a Unix shell (macOS or Linux; the
Mac disk image only on a Mac).

```bash
npm ci
npm run build && npm start   # build and run
npm run build:win            # Windows zip in release/
sh scripts/build-mac.sh --ad-hoc   # Mac dmg in release/ (Apple Silicon), for the Mac that builds it
```

Recent versions of npm do not run install scripts without approval: if Electron does not start
after `npm ci`, run `node node_modules/electron/install.js`. Development mode (`npm run dev`) does
not load the JPEG codecs; use the build.

Copyright 2026 Graziano Taddei.
