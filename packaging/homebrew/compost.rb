# Homebrew formula for compost, meant for the tap repo they-juanreina/homebrew-tap
# as Formula/compost.rb (that repo does not exist yet); kept here in-tree as the
# source of truth. Bump url + sha256 after each npm release. Homebrew's npm
# install refuses releases younger than 24h, so a fresh version only installs
# the next day.
#
#   brew tap they-juanreina/tap
#   brew install compost
#
# Bundles the Node CLI. On Apple Silicon, transcription runs natively
# (see docs/transcription.md); Docker/OrbStack is the cross-platform fallback.
class Compost < Formula
  desc "Local-first, AI-first research analysis harness for coding agents and humans"
  homepage "https://github.com/they-juanreina/compost"
  url "https://registry.npmjs.org/@they-juanreina/compost-cli/-/compost-cli-0.2.2.tgz"
  sha256 "bf35789bf14e5c481b17d76644e975e0b3c91d9c974c7aaf3ceccb51d79111cf"
  license "MIT"

  depends_on "ffmpeg"
  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  def caveats
    <<~EOS
      Transcription runs natively on Apple Silicon (see docs/transcription.md).
      Cross-platform fallback via OrbStack/Docker:
        docker compose -f #{opt_prefix}/transcriber/compose.yaml up -d
        curl http://localhost:7862/health
      Ollama is required for embeddings + local chat:
        brew install ollama && ollama pull bge-m3
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/compost --version")
  end
end
